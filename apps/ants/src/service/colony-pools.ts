import { COLONY_POOL_FACTORIES } from '@antseed/node';
import { COLONY_POOL_ABI, epochBatches, multicallRead, isColonyPool, parseWorkerPayoutLink, PENDING_EMISSIONS_ABI } from '@antseed/node/payments';
import { Interface, ZeroAddress } from 'ethers';
import type { WorkerPayoutLinkRequest, ColonyEmissionsPull, ColonyEpoch, ColonyPoolClaimRequest, ColonyPoolForgetRequest, ColonyPoolsView } from '../api-types.js';
import { WalletStepError } from '../wallet-errors.js';
import type { AntsContext } from './context.js';
import type { StepReporter } from './steps.js';

/**
 * Reads of a confirmed write's result (payoutOf after setPayout, the pool after a pull), and the
 * wait between them: a load-balanced RPC can lag (or fail on) the receipt.
 */
const CONFIRMED_READ_ATTEMPTS = 5;
const CONFIRMED_READ_RETRY_MS = 1_000;

/**
 * `read` until `done` holds of its answer: the first at once, then CONFIRMED_READ_RETRY_MS apart,
 * at most CONFIRMED_READ_ATTEMPTS times. Returns the last answer read (null if none) and the last
 * read's error (null when it answered).
 */
async function readUntil<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<{ value: T | null; error: unknown }> {
  let value: T | null = null;
  let error: unknown = null;
  for (let attempt = 0; attempt < CONFIRMED_READ_ATTEMPTS && (value === null || !done(value)); attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, CONFIRMED_READ_RETRY_MS));
    try {
      value = await read();
      error = null;
    } catch (caught) {
      error = caught;
    }
  }
  return { value, error };
}

/**
 * The block a pool's views are read at: the latest, or (after a pull) its receipt's block, so the
 * read includes it whichever RPC endpoint answers.
 */
interface ReadAt { blockTag?: number }

function readOptions(at: ReadAt): { blockTag?: number } {
  return at.blockTag === undefined ? {} : { blockTag: at.blockTag };
}

/** Every finished epoch: pool ANTS never expire, so none is left out (epochs are weekly). */
function finishedEpochs(currentEpoch: number): number[] {
  return Array.from({ length: Math.max(0, currentEpoch) }, (_, index) => index);
}

/** The per-epoch views read in bulk; claims and single reads go through ColonyPoolClient. */
const EPOCH_READS = new Interface(COLONY_POOL_ABI);
/** The emissions contract's per-epoch view of what a pull would bring the pool, and its own clock. */
const EMISSIONS_READS = new Interface([PENDING_EMISSIONS_ABI, 'function currentEpoch() view returns (uint256)']);
/** The pool's registry: the emissions contract it names now, the one a pull may always name. */
const REGISTRY_READS = new Interface(['function emissions() view returns (address)']);
/** Unpulled (source, epoch) pairs a pool may list, and epochs a source's clock may report: weekly epochs would take a century to reach it. */
const MAX_UNPULLED = 5_000;
/**
 * The views one read of the colony pools' ANTS may ask for, across every pool, emissions contract,
 * epoch and linked Mac. Each limit above holds on its own, yet their product could still run to
 * millions: a pool whose reads don't fit in what is left gets an ANTS error instead (its USDC stays
 * shown and claimable), checked before any epoch or read list is built.
 */
const MAX_REWARD_READS = 50_000;

/** What is left of MAX_REWARD_READS for one read of the pools, shared by every pool it covers. */
class ReadBudget {
  private left = MAX_REWARD_READS;

  /** Takes `reads` for `pool`, or throws, taking nothing, when they don't fit in what is left. */
  take(pool: string, reads: number): void {
    if (reads > this.left) {
      throw new Error(`Colony pool ${pool}: its ANTS would take ${reads} reads, more than the ${this.left} left (at most ${MAX_REWARD_READS} across every colony pool)`);
    }
    this.left -= reads;
  }
}

/**
 * One view per argument list, batched through Multicall3 (one `eth_call` per
 * chunk instead of one per epoch). A read that fails throws: a missing value
 * must never show as zero owed.
 */
async function readEach(ctx: AntsContext, pool: string, method: string, argsList: unknown[][], at: ReadAt = {}): Promise<bigint[]> {
  const values = await multicallRead(ctx.provider(), argsList.map((args) => ({ target: pool, iface: EPOCH_READS, method, args })), readOptions(at));
  return values.map((value) => {
    const amount = value?.[0];
    if (typeof amount !== 'bigint') throw new Error(`Colony pool ${pool}: ${method} unavailable.`);
    return amount;
  });
}

/** USDC and ANTS each configured colony pool owes the connected wallet. */
export async function colonyPools(ctx: AntsContext): Promise<ColonyPoolsView> {
  const addresses = ctx.colonyPoolAddresses();
  if (addresses.length === 0 || ctx.address === ZeroAddress) return { pools: [] };
  const budget = new ReadBudget();
  // One pool that can't be read (a bad link, an RPC error) must not hide the others.
  return {
    pools: await Promise.all(addresses.map(async (address) => {
      try {
        return await readColonyPool(ctx, address, budget);
      } catch (error) {
        return {
          address, usdcOwed: '0', antsOwed: '0', antsEpochs: [], pulls: [],
          error: error instanceof Error ? error.message : String(error),
          forgettable: ctx.isLinkedColonyPool(address),
        };
      }
    })),
  };
}

type ColonyPoolView = ColonyPoolsView['pools'][number];
/** A pool's ANTS for the connected wallet. */
type ColonyAnts = Pick<ColonyPoolView, 'antsOwed' | 'antsEpochs' | 'pulls' | 'outrightAnts' | 'workerAnts'>;

/**
 * What one colony pool owes the connected wallet. Its USDC is read on its own: an ANTS read that
 * fails (the pool's registry and emissions contracts included, which only the ANTS need) leaves the
 * USDC shown and claimable, with the ANTS failure beside it.
 */
async function readColonyPool(ctx: AntsContext, address: string, budget: ReadBudget): Promise<ColonyPoolView> {
  const [usdcOwed] = await readEach(ctx, address, 'usdcBalance', [[ctx.address]]);
  const forgettable = ctx.isLinkedColonyPool(address);
  let ants: ColonyAnts;
  try {
    const { currentSource: _current, ...read } = await readColonyAnts(ctx, address, {}, budget);
    ants = read;
  } catch (error) {
    return {
      address, usdcOwed: usdcOwed!.toString(), antsOwed: '0', antsEpochs: [], pulls: [],
      antsError: error instanceof Error ? error.message : String(error), forgettable,
    };
  }
  return { address, usdcOwed: usdcOwed!.toString(), ...ants, forgettable };
}

/**
 * The (emissions contract, epoch) pairs the pool's ANTS ledger (epochWeight, pendingAnts,
 * epochTotalWeight, claimAnts) can owe in: it is keyed by both, so every epoch ended on each
 * emissions contract the pool settled under or lists (`clocks`, each contract's current epoch) is
 * one entry, by source then epoch. An epoch a source funded stays owed after its pull unlists it.
 */
function ledgerEpochs(clocks: Map<string, number>): ColonyEpoch[] {
  return dedupePulls([...clocks].flatMap(([source, clock]) => finishedEpochs(clock).map((epoch) => ({ source, epoch }))));
}

/** A (source, epoch) pair as one set or map key. */
function epochKey({ source, epoch }: ColonyEpoch): string {
  return `${source.toLowerCase()}:${epoch}`;
}

/**
 * The ANTS one colony pool owes the connected wallet over every finished epoch, read at `at` within
 * `budget`, and the emissions contract the pool's registry names now (`currentSource`, lowercase).
 */
async function readColonyAnts(ctx: AntsContext, address: string, at: ReadAt = {}, budget = new ReadBudget()): Promise<ColonyAnts & { currentSource: string }> {
  // Macs linked here keep their ANTS from before the link (older epochs than it moved): this
  // wallet claims those with claimAntsFor, but only while each Mac's payout is still this wallet.
  const linked = ctx.colonyPoolWorkers(address).filter((worker) => worker !== ctx.address.toLowerCase());
  budget.take(address, linked.length);
  const [{ listed, clocks, current }, payoutReads, roles] = await Promise.all([
    unpulledPairs(ctx, address, at, budget),
    // One batched read for every linked Mac's payout; a failed read fails the pool, never reads as unlinked.
    multicallRead(ctx.provider(), linked.map((worker) => ({ target: address, iface: EPOCH_READS, method: 'payoutOf', args: [worker] })), readOptions(at)),
    outrightRoles(ctx, address, at),
  ]);
  const payouts = payoutReads.map((result) => {
    const payout = result?.[0];
    if (typeof payout !== 'string') throw new Error(`Colony pool ${address}: payoutOf unavailable.`);
    return payout;
  });
  const workers = linked.filter((_, index) => payouts[index]!.toLowerCase() === ctx.address.toLowerCase());
  const accounts = [ctx.address, ...workers];
  // Before any epoch list is built: each account's weight and ANTS in every finished epoch, and each
  // epoch's upstream reward and total weight for the pulls (the listed pairs are among those epochs).
  const finished = [...clocks.values()].reduce((sum, clock) => sum + Math.max(0, clock), 0);
  budget.take(address, finished * (accounts.length + 1) * 2);
  const epochs = ledgerEpochs(clocks);
  const [[outright], [own, ...workerEarnings]] = await Promise.all([
    readEach(ctx, address, 'antsOwed', [[ctx.address]], at),
    accountsAnts(ctx, address, accounts, epochs, at) as Promise<[AccountAnts, ...AccountAnts[]]>,
  ]);
  const weighted = new Set([own, ...workerEarnings].flatMap((earned) => earned.weighted.map(epochKey)));
  // Every epoch ended on each emissions contract the pool settled under, pulled from that contract.
  const pulls = await pullablePairs(ctx, address, listed, weighted, epochs, roles, at);
  const pullable = new Set(pulls.map(epochKey));
  // A linked Mac stays in the claim while it has ANTS to claim now or after a pull of its epochs.
  const workerAnts = workers
    .map((worker, index) => ({ worker, earned: workerEarnings[index]! }))
    .filter(({ earned }) => earned.epochs.length > 0 || earned.weighted.some((pair) => pullable.has(epochKey(pair))))
    .map(({ worker, earned }) => ({ worker, antsOwed: earned.owed.toString(), antsEpochs: earned.epochs }));
  const antsOwed = workerEarnings.reduce((sum, earned) => sum + earned.owed, own.owed + outright!);
  return {
    antsOwed: antsOwed.toString(), antsEpochs: own.epochs, pulls,
    ...(outright! > 0n ? { outrightAnts: outright!.toString() } : {}),
    ...(workerAnts.length > 0 ? { workerAnts } : {}),
    currentSource: current,
  };
}

interface AccountAnts { owed: bigint; epochs: ColonyEpoch[]; weighted: ColonyEpoch[] }

/**
 * What each of `accounts` has earned in ANTS on a pool over `epochs` (in
 * `accounts` order): the (source, epoch) pairs it has weight in, and what it
 * can claim now. One batched read per phase covers every account.
 */
async function accountsAnts(ctx: AntsContext, pool: string, accounts: string[], epochs: ColonyEpoch[], at: ReadAt): Promise<AccountAnts[]> {
  const pairs = accounts.flatMap((account) => epochs.map(({ source, epoch }) => ({ account, source, epoch })));
  // Only an epoch the account has weight in can owe it ANTS, so the rest cost one batched read each.
  const weights = await readEach(ctx, pool, 'epochWeight', pairs.map(({ account, source, epoch }) => [source, epoch, account]), at);
  const weighted = pairs.filter((_, index) => weights[index]! > 0n);
  const owed = await readEach(ctx, pool, 'pendingAnts', weighted.map(({ account, source, epoch }) => [account, source, [epoch]]), at);
  const byAccount = new Map(accounts.map((account): [string, AccountAnts] => [account, { owed: 0n, epochs: [], weighted: [] }]));
  weighted.forEach(({ account, source, epoch }, index) => {
    const earned = byAccount.get(account)!;
    earned.weighted.push({ source, epoch });
    earned.owed += owed[index]!;
    if (owed[index]! > 0n) earned.epochs.push({ source, epoch });
  });
  return accounts.map((account) => byAccount.get(account)!);
}

/**
 * The finished epochs the pool earned weight in and has not pulled, each with
 * the emissions contract it pulls them from (`unpulledEpochCount`,
 * `unpulledEpochAt`); the current epoch of every emissions contract the pool
 * settled under (`emissionsSourceAt`), lists, or its registry names now
 * (`current`), keyed by lowercase address. The pool also lists the current,
 * unfinished epoch: each source keeps its own clock, read from the source
 * itself at `at`, so a pair counts once its epoch ended there. An unreadable
 * answer fails the pool rather than hide those rewards.
 */
async function unpulledPairs(
  ctx: AntsContext, pool: string, at: ReadAt, budget: ReadBudget,
): Promise<{ listed: ColonyEmissionsPull[]; clocks: Map<string, number>; current: string }> {
  const [count, sourceCount, current] = await Promise.all([
    readEach(ctx, pool, 'unpulledEpochCount', [[]], at).then(([value]) => value!),
    readEach(ctx, pool, 'emissionsSourceCount', [[]], at).then(([value]) => value!),
    currentEmissions(ctx, pool, at),
  ]);
  if (count > BigInt(MAX_UNPULLED)) throw new Error(`Colony pool ${pool}: lists ${count} unpulled epochs, more than any real schedule.`);
  if (sourceCount > BigInt(MAX_UNPULLED)) throw new Error(`Colony pool ${pool}: lists ${sourceCount} emissions contracts, more than any real registry.`);
  budget.take(pool, Number(count) + Number(sourceCount));
  const [entries, sourceEntries] = await Promise.all([
    multicallRead(ctx.provider(), Array.from({ length: Number(count) }, (_, index) => ({
      target: pool, iface: EPOCH_READS, method: 'unpulledEpochAt', args: [index],
    })), readOptions(at)),
    multicallRead(ctx.provider(), Array.from({ length: Number(sourceCount) }, (_, index) => ({
      target: pool, iface: EPOCH_READS, method: 'emissionsSourceAt', args: [index],
    })), readOptions(at)),
  ]);
  const listed = entries.map((entry) => {
    const [source, epoch]: unknown[] = entry ?? [];
    if (typeof source !== 'string' || typeof epoch !== 'bigint') throw new Error(`Colony pool ${pool}: unpulledEpochAt unavailable.`);
    return { source: source.toLowerCase(), epoch: Number(epoch) };
  });
  const sources = sourceEntries.map((entry) => {
    const source: unknown = entry?.[0];
    if (typeof source !== 'string') throw new Error(`Colony pool ${pool}: emissionsSourceAt unavailable.`);
    return source.toLowerCase();
  });
  const known = [...new Set([current, ...sources, ...listed.map((pull) => pull.source)])];
  budget.take(pool, known.length);
  const reads = await multicallRead(ctx.provider(), known.map((source) => ({ target: source, iface: EMISSIONS_READS, method: 'currentEpoch', args: [] })), readOptions(at));
  const clocks = new Map<string, number>();
  known.forEach((source, index) => {
    const epoch: unknown = reads[index]?.[0];
    if (typeof epoch !== 'bigint') throw new Error(`Emissions contract ${source}: currentEpoch unavailable.`);
    if (epoch > BigInt(MAX_UNPULLED)) throw new Error(`Emissions contract ${source}: reports epoch ${epoch}, more than any real schedule.`);
    clocks.set(source, Number(epoch));
  });
  return { listed: dedupePulls(listed.filter((pull) => pull.epoch < clocks.get(pull.source)!)), clocks, current };
}

/** The emissions contract the pool's own registry names at `at` (lowercase): the dashboard's stack may differ. */
async function currentEmissions(ctx: AntsContext, pool: string, at: ReadAt): Promise<string> {
  const [registryRead] = await multicallRead(ctx.provider(), [{ target: pool, iface: EPOCH_READS, method: 'registry', args: [] }], readOptions(at));
  const registry: unknown = registryRead?.[0];
  if (typeof registry !== 'string') throw new Error(`Colony pool ${pool}: registry unavailable.`);
  const [emissionsRead] = await multicallRead(ctx.provider(), [{ target: registry, iface: REGISTRY_READS, method: 'emissions', args: [] }], readOptions(at));
  const emissions: unknown = emissionsRead?.[0];
  if (typeof emissions !== 'string' || emissions === ZeroAddress) throw new Error(`Registry ${registry}: emissions unavailable.`);
  return emissions.toLowerCase();
}

/** `pulls` once each, by source then epoch. */
function dedupePulls(pulls: ColonyEpoch[]): ColonyEpoch[] {
  const unique = new Map(pulls.map((pull) => [epochKey(pull), pull]));
  return [...unique.values()].sort((a, b) => (a.source === b.source ? a.epoch - b.epoch : a.source < b.source ? -1 : 1));
}

/** What a pull of the pool's emissions credits the connected wallet outright (`antsOwed`), whatever its weight. */
interface OutrightRoles {
  /** The operator fee of every rewarded epoch that took one (each epoch's own fee). */
  fee: boolean;
  /** The reward of every epoch nobody has weight in. */
  remainder: boolean;
}

async function outrightRoles(ctx: AntsContext, pool: string, at: ReadAt): Promise<OutrightRoles> {
  const methods = ['operatorFeeRecipient', 'remainderRecipient'];
  const [feeRecipient, remainderRecipient] = (await multicallRead(ctx.provider(), methods.map((method) => ({ target: pool, iface: EPOCH_READS, method, args: [] })), readOptions(at)))
    .map((result, index) => {
      // Unreadable recipients fail the pool: they must never read as "not this wallet".
      if (result?.[0] === undefined || result[0] === null) throw new Error(`Colony pool ${pool}: ${methods[index]} unavailable.`);
      return result[0];
    });
  const isWallet = (recipient: unknown): boolean => typeof recipient === 'string' && recipient.toLowerCase() === ctx.address.toLowerCase();
  return { fee: isWallet(feeRecipient), remainder: isWallet(remainderRecipient) };
}

/**
 * The pulls worth making, as the Mac app reads them (Rewards.swift):
 * - a pair the pool lists (`listed`) that somebody read here has weight in
 *   (`weighted`, `epochKey`s), unless its source shows no seller reward for it (the pull would only
 *   spend gas).
 * - a pull that credits the wallet outright: when it is the fee recipient,
 *   every listed pair and every finished epoch of each emissions contract the
 *   pool settled under (`scanned`) whose own fee is not zero; when it is the
 *   remainder recipient, those of the scanned epochs nobody has weight in.
 * A pair whose reward can't be read is kept, listed or scanned, so the pull can
 * say why rather than its ANTS silently go missing. Each pair's reward is read
 * once, in one batched read across sources.
 */
async function pullablePairs(
  ctx: AntsContext, pool: string, listed: ColonyEmissionsPull[], weighted: Set<string>, scanned: ColonyEmissionsPull[], roles: OutrightRoles, at: ReadAt,
): Promise<ColonyEmissionsPull[]> {
  const earned = listed.filter((pull) => weighted.has(epochKey(pull)));
  const outright = dedupePulls([...(roles.fee ? listed : []), ...(roles.fee || roles.remainder ? scanned : [])]);
  const candidates = dedupePulls([...earned, ...outright]);
  const pending = await multicallRead(ctx.provider(), candidates.map(({ source, epoch }) => ({
    target: source, iface: EMISSIONS_READS, method: 'pendingEmissions', args: [pool, [epoch]],
  })), readOptions(at));
  const rewards = new Map<string, bigint>();
  candidates.forEach((pull, index) => {
    const seller: unknown = pending[index]?.[0];
    if (typeof seller === 'bigint') rewards.set(epochKey(pull), seller);
  });
  const worthPulling = (pull: ColonyEmissionsPull): boolean => (rewards.get(epochKey(pull)) ?? 1n) > 0n;
  const rewarded = outright.filter(worthPulling);
  const pairArgs = (pulls: ColonyEmissionsPull[]) => pulls.map((pull) => [pull.source, pull.epoch]);
  const fees = roles.fee ? await readEach(ctx, pool, 'epochOperatorFeeBps', pairArgs(rewarded), at) : [];
  const takesFee = (index: number): boolean => (fees[index] ?? 0n) > 0n;
  const credited = rewarded.filter((_, index) => takesFee(index));
  if (roles.remainder) {
    const scannedKeys = new Set(scanned.map(epochKey));
    const rest = rewarded.filter((pull, index) => !takesFee(index) && scannedKeys.has(epochKey(pull)));
    const totals = await readEach(ctx, pool, 'epochTotalWeight', pairArgs(rest), at);
    credited.push(...rest.filter((_, index) => totals[index] === 0n));
  }
  return dedupePulls([...earned.filter(worthPulling), ...credited]);
}

export async function claimColonyPool(ctx: AntsContext, request: ColonyPoolClaimRequest, report: StepReporter): Promise<{ hashes: string[] }> {
  const signer = ctx.requireSigner();
  const address = request.pool.toLowerCase();
  if (!ctx.colonyPoolAddresses().includes(address)) throw new Error('Unknown colony pool');
  const pool = ctx.colonyPool(request.pool);
  const connected = ctx.address !== ZeroAddress;
  const hashes: string[] = [];
  // USDC needs only the wallet's balance: an ANTS-side read (an epoch, a linked Mac) never blocks it.
  if (request.usdc && connected && await pool.usdcBalance(ctx.address) > 0n) {
    const hash = await pool.claimUsdc(signer);
    hashes.push(hash);
    await report('USDC claimed from the colony pool', hash);
  }
  let antsOpen = true;
  if (request.ants && connected) {
    try {
      antsOpen = await claimAnts(ctx, address, pool, signer, hashes, report);
    } catch (error) {
      // Claimed USDC (and confirmed pulls) stay done: report the ANTS failure, or the wallet step the
      // user stopped at, as its own step rather than fail the whole claim.
      if (hashes.length === 0) throw error;
      await report(`ANTS not claimed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (hashes.length === 0) {
    throw new Error(antsOpen ? 'Nothing to claim from this colony pool' : 'Nothing to claim yet: this pool\'s ANTS stay owed until ANTS transfers open');
  }
  return { hashes };
}

/** The block `hash` confirmed in, read back with retries (an endpoint can lag the one that confirmed it). */
async function receiptBlock(ctx: AntsContext, hash: string): Promise<number> {
  const { value, error } = await readUntil(() => ctx.provider().getTransactionReceipt(hash), (receipt) => receipt !== null);
  if (!value) {
    throw new Error(`Could not read the pull's receipt back${error ? ` (${error instanceof Error ? error.message : String(error)})` : ''}; claim again for the ANTS`);
  }
  return value.blockNumber;
}

/** Pull and claim the ANTS a pool owes the wallet and the Macs linked to it; pushes each hash. Returns whether ANTS transfers are open. */
async function claimAnts(
  ctx: AntsContext,
  address: string,
  pool: ReturnType<AntsContext['colonyPool']>,
  signer: ReturnType<AntsContext['requireSigner']>,
  hashes: string[],
  report: StepReporter,
): Promise<boolean> {
  let view = await readColonyAnts(ctx, address);
  if (view.pulls.length > 0) {
    // The pool holds no ANTS for an epoch until someone pulls its emissions (anyone may; repeats are no-ops),
    // from each emissions contract that holds them, named in the call (claimEpochEmissions refuses one the
    // pool never settled under that the registry doesn't name either). A pull can fail on-chain (e.g. the seller reward is still
    // locked); the funded epochs are claimed anyway. A wallet step the user stopped ends the claim instead.
    let lastPull: string | null = null;
    for (const [source, sourceEpochs] of epochsBySource(view.pulls)) {
      for (const batch of epochBatches(sourceEpochs)) {
        try {
          const hash = await pool.claimEpochEmissions(signer, source, batch);
          hashes.push(hash);
          lastPull = hash;
          await report(source === view.currentSource
            ? 'Colony pool emissions pulled for finished epochs'
            : 'Colony pool emissions pulled from an earlier emissions contract', hash);
        } catch (error) {
          if (error instanceof WalletStepError) throw error;
          await report(`Colony pool emissions not pulled yet: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (lastPull) {
      // Claim from what the pool holds once the pulls landed: read at the last pull's block (a later
      // read could reach an endpoint that hasn't seen it, and claim from before the pull).
      const at = { blockTag: await receiptBlock(ctx, lastPull) };
      const { value, error } = await readUntil(() => readColonyAnts(ctx, address, at), () => true);
      if (!value) throw error instanceof Error ? error : new Error(String(error));
      view = value;
    }
  }
  // Until ANTS transfers open, the pool keeps what it owes: say so rather than send claims that revert.
  const antsOpen = await pool.antsTransferable();
  if (!antsOpen) {
    if (view.antsEpochs.length > 0 || (view.workerAnts?.length ?? 0) > 0 || view.outrightAnts !== undefined) {
      await report('ANTS stay owed in the colony pool until ANTS transfers open; claim them then');
    }
    return false;
  }
  // One claim per emissions contract (and MAX_EPOCHS_PER_CLAIM epochs): the pool keys ANTS by both.
  for (const [source, epochs] of epochsBySource(view.antsEpochs)) {
    for (const batch of epochBatches(epochs)) {
      const hash = await pool.claimAnts(signer, source, batch);
      hashes.push(hash);
      await report('ANTS claimed from the colony pool', hash);
    }
  }
  // Each linked Mac's own older ANTS: the pool pays them only to its payout, this wallet.
  for (const linked of view.workerAnts ?? []) {
    for (const [source, epochs] of epochsBySource(linked.antsEpochs)) {
      for (const batch of epochBatches(epochs)) {
        const hash = await pool.claimAntsFor(signer, linked.worker, source, batch);
        hashes.push(hash);
        await report(`ANTS a linked Mac (${linked.worker.slice(0, 10)}…) earned before its link claimed to this wallet`, hash);
      }
    }
  }
  if (view.outrightAnts !== undefined) {
    const hash = await pool.claimOwedAnts(signer);
    hashes.push(hash);
    await report('ANTS the colony pool owed this wallet outright claimed', hash);
  }
  return true;
}

/** The epochs of `pulls` per emissions contract (lowercase), in order. */
function epochsBySource(pulls: ColonyEpoch[]): Map<string, number[]> {
  const bySource = new Map<string, number[]>();
  for (const { source, epoch } of pulls) {
    const key = source.toLowerCase();
    const epochs = bySource.get(key);
    if (epochs) epochs.push(epoch);
    else bySource.set(key, [epoch]);
  }
  return bySource;
}

/**
 * Throws unless `pool` is a genuine AntseedColonyPool: one this chain's published
 * factory created. A pool configured for the dashboard is trusted as configured.
 */
async function assertGenuineColonyPool(ctx: AntsContext, pool: string): Promise<void> {
  const address = pool.toLowerCase();
  if (ctx.colonyPoolAddresses().includes(address) && !ctx.isLinkedColonyPool(address)) return;
  if (await ctx.provider().getCode(pool) === '0x') throw new Error(`${pool} is not a contract, so this link code is not for a colony pool`);
  const factory = (COLONY_POOL_FACTORIES as Record<string, string | undefined>)[ctx.chain.chainId];
  if (!factory) throw new Error(`No Antseed colony pool factory is published for chain ${ctx.chain.chainId}: configure the pool to link Macs on it`);
  if (!await isColonyPool(ctx.provider(), factory, pool)) {
    throw new Error(`${pool} is not an Antseed colony pool (the published factory did not create it), so this link code cannot be submitted`);
  }
}

/**
 * Submit a Mac's signed payout authorization from the connected wallet, so the
 * pool pays that Mac's future earnings here. Idempotent: when the pool already
 * pays this Mac to the wallet (an earlier submission confirmed but its follow-up
 * failed, or the Mac linked through its own app), it records the pool and the Mac
 * here without sending the spent authorization again.
 */
export async function linkWorkerPayout(ctx: AntsContext, request: WorkerPayoutLinkRequest, report: StepReporter): Promise<{ hash: string | null; pool: string; worker: string }> {
  const authorization = parseWorkerPayoutLink(request.code);
  if (!authorization) throw new Error('This is not a valid Mac link code');
  if (authorization.chainId !== ctx.chain.evmChainId) throw new Error(`This link is for chain ${authorization.chainId}, not ${ctx.chain.evmChainId}`);
  const signer = ctx.requireSigner();
  const wallet = await signer.getAddress();
  if (wallet.toLowerCase() !== authorization.payout.toLowerCase()) {
    throw new Error(`This link pays ${authorization.payout}; connect that wallet to submit it`);
  }
  // The code only proves its own format: check that it names a genuine colony pool before sending or
  // saving anything, since a look-alike contract could answer payoutOf and report earnings it never pays.
  await assertGenuineColonyPool(ctx, authorization.pool);
  const pool = ctx.colonyPool(authorization.pool);
  let current: string;
  try {
    current = await pool.payoutOf(authorization.worker);
  } catch {
    throw new Error(`${authorization.pool} is not a colony pool, so this link code cannot be submitted`);
  }
  const isPayout = (recorded: string | null): boolean => recorded?.toLowerCase() === authorization.payout.toLowerCase();
  let hash: string | null = null;
  if (isPayout(current)) {
    await report('This Mac already pays to this wallet: nothing to send');
  } else {
    hash = await pool.setPayout(signer, authorization);
    // Report success, and remember the pool, only once the contract records this wallet.
    const { value: recorded, error: lastError } = await readUntil(() => pool.payoutOf(authorization.worker), isPayout);
    if (!isPayout(recorded)) {
      throw new Error(recorded === null
        ? `Could not read the Mac's payout after the link confirmed (${lastError instanceof Error ? lastError.message : String(lastError)}); submit the same code again to finish`
        : `The colony pool did not record this wallet for the Mac (it pays ${recorded})`);
    }
    await report('Mac linked: its earnings now pay to this wallet', hash);
  }
  // The link is on-chain either way, but without the save a restart forgets the pool (until it is
  // configured) or the Mac (whose ANTS from before the link this wallet then can't see here). So a
  // failed save fails the step: submitting the same code again finds the link recorded and saves again.
  // Saved even when this session already shows the pool: another session may have forgotten it on disk.
  try {
    await ctx.rememberColonyPool(authorization.pool);
    await ctx.rememberColonyPoolWorker(authorization.pool, authorization.worker);
  } catch (error) {
    throw new Error(`The Mac is linked, but this dashboard could not save it for later sessions (${error instanceof Error ? error.message : String(error)}); submit the same code again to finish`);
  }
  return { hash, pool: authorization.pool, worker: authorization.worker };
}

/** Stop showing a colony pool linked from this dashboard (e.g. one that can no longer be read). */
export async function forgetColonyPool(ctx: AntsContext, request: ColonyPoolForgetRequest): Promise<{ pool: string }> {
  if (!request?.pool || !/^0x[0-9a-fA-F]{40}$/.test(request.pool)) throw new Error('Name the colony pool to forget');
  await ctx.forgetColonyPool(request.pool);
  return { pool: request.pool.toLowerCase() };
}
