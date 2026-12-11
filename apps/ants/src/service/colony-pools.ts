import { COLONY_POOL_ABI, epochBatches, multicallRead, parseWorkerPayoutLink, PENDING_EMISSIONS_ABI } from '@antseed/node/payments';
import { Interface, ZeroAddress } from 'ethers';
import type { WorkerPayoutLinkRequest, ColonyEmissionsPull, ColonyPoolClaimRequest, ColonyPoolForgetRequest, ColonyPoolsView } from '../api-types.js';
import type { AntsContext, ResolvedStack } from './context.js';
import type { StepReporter } from './steps.js';

/** Reads of payoutOf after setPayout confirms, and the wait between them. */
const PAYOUT_READ_ATTEMPTS = 5;
const PAYOUT_READ_RETRY_MS = 1_000;

/** Every finished epoch: pool ANTS never expire, so none is left out (epochs are weekly). */
function finishedEpochs(currentEpoch: number): number[] {
  return Array.from({ length: Math.max(0, currentEpoch) }, (_, index) => index);
}

/** The per-epoch views read in bulk; claims and single reads go through ColonyPoolClient. */
const EPOCH_READS = new Interface(COLONY_POOL_ABI);
/** The emissions contract's per-epoch view of what a pull would bring the pool, and its own clock. */
const EMISSIONS_READS = new Interface([PENDING_EMISSIONS_ABI, 'function currentEpoch() view returns (uint256)']);
/** Unpulled (source, epoch) pairs a pool may list, and epochs a source's clock may report: weekly epochs would take a century to reach it. */
const MAX_UNPULLED = 5_000;

/**
 * One view per argument list, batched through Multicall3 (one `eth_call` per
 * chunk instead of one per epoch). A read that fails throws: a missing value
 * must never show as zero owed.
 */
async function readEach(ctx: AntsContext, pool: string, method: string, argsList: unknown[][]): Promise<bigint[]> {
  const values = await multicallRead(ctx.provider(), argsList.map((args) => ({ target: pool, iface: EPOCH_READS, method, args })));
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
  const stack = await ctx.stack();
  // One pool that can't be read (a bad link, an RPC error) must not hide the others.
  return {
    pools: await Promise.all(addresses.map(async (address) => {
      try {
        return await readColonyPool(ctx, address, stack);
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

/** What one colony pool owes the connected wallet over every finished epoch, read against `stack`. */
async function readColonyPool(ctx: AntsContext, address: string, stack: ResolvedStack): Promise<ColonyPoolsView['pools'][number]> {
  const pool = ctx.colonyPool(address);
  const current = stack.registryPointers.emissions.toLowerCase();
  const finished = finishedEpochs(stack.currentEpoch);
  // Macs linked here keep their ANTS from before the link (older epochs than it moved): this
  // wallet claims those with claimAntsFor, but only while each Mac's payout is still this wallet.
  const linked = ctx.colonyPoolWorkers(address).filter((worker) => worker !== ctx.address.toLowerCase());
  const [{ listed, clocks }, payoutReads, roles] = await Promise.all([
    unpulledPairs(ctx, address, current, stack.currentEpoch),
    // One batched read for every linked Mac's payout; a failed read fails the pool, never reads as unlinked.
    multicallRead(ctx.provider(), linked.map((worker) => ({ target: address, iface: EPOCH_READS, method: 'payoutOf', args: [worker] }))),
    outrightRoles(ctx, address),
  ]);
  // Every epoch ended on some emissions contract the pool settled under: an earlier one's clock may run past
  // the current one's, and an epoch it funded stays owed after its pull unlists it.
  const epochs = finishedEpochs(Math.max(...clocks.values()));
  const payouts = payoutReads.map((result) => {
    const payout = result?.[0];
    if (typeof payout !== 'string') throw new Error(`Colony pool ${address}: payoutOf unavailable.`);
    return payout;
  });
  const workers = linked.filter((_, index) => payouts[index]!.toLowerCase() === ctx.address.toLowerCase());
  const [usdcOwed, outright, [own, ...workerEarnings]] = await Promise.all([
    pool.usdcBalance(ctx.address),
    pool.antsOwed(ctx.address),
    accountsAnts(ctx, address, [ctx.address, ...workers], epochs) as Promise<[AccountAnts, ...AccountAnts[]]>,
  ]);
  const weighted = new Set([own, ...workerEarnings].flatMap((earned) => earned.weighted));
  const pulls = await pullablePairs(ctx, address, listed, weighted, finished.map((epoch) => ({ source: current, epoch })), roles);
  const pullable = new Set(pulls.map((pull) => pull.epoch));
  // A linked Mac stays in the claim while it has ANTS to claim now or after a pull of its epochs.
  const workerAnts = workers
    .map((worker, index) => ({ worker, earned: workerEarnings[index]! }))
    .filter(({ earned }) => earned.epochs.length > 0 || earned.weighted.some((epoch) => pullable.has(epoch)))
    .map(({ worker, earned }) => ({ worker, antsOwed: earned.owed.toString(), antsEpochs: earned.epochs }));
  const antsOwed = workerEarnings.reduce((sum, earned) => sum + earned.owed, own.owed + outright);
  return {
    address, usdcOwed: usdcOwed.toString(), antsOwed: antsOwed.toString(), antsEpochs: own.epochs, pulls,
    ...(outright > 0n ? { outrightAnts: outright.toString() } : {}),
    ...(workerAnts.length > 0 ? { workerAnts } : {}),
    forgettable: ctx.isLinkedColonyPool(address),
  };
}

interface AccountAnts { owed: bigint; epochs: number[]; weighted: number[] }

/**
 * What each of `accounts` has earned in ANTS on a pool over `epochs` (in
 * `accounts` order): the epochs it has weight in, and what it can claim now.
 * One batched read per phase covers every account.
 */
async function accountsAnts(ctx: AntsContext, pool: string, accounts: string[], epochs: number[]): Promise<AccountAnts[]> {
  const pairs = accounts.flatMap((account) => epochs.map((epoch) => ({ account, epoch })));
  // Only an epoch the account has weight in can owe it ANTS, so the rest cost one batched read each.
  const weights = await readEach(ctx, pool, 'epochWeight', pairs.map(({ account, epoch }) => [epoch, account]));
  const weighted = pairs.filter((_, index) => weights[index]! > 0n);
  const owed = await readEach(ctx, pool, 'pendingAnts', weighted.map(({ account, epoch }) => [account, [epoch]]));
  const byAccount = new Map(accounts.map((account): [string, AccountAnts] => [account, { owed: 0n, epochs: [], weighted: [] }]));
  weighted.forEach(({ account, epoch }, index) => {
    const earned = byAccount.get(account)!;
    earned.weighted.push(epoch);
    earned.owed += owed[index]!;
    if (owed[index]! > 0n) earned.epochs.push(epoch);
  });
  return accounts.map((account) => byAccount.get(account)!);
}

/**
 * The finished epochs the pool earned weight in and has not pulled, each with
 * the emissions contract it pulls them from (`unpulledEpochCount`,
 * `unpulledEpochAt`), and the current epoch of every emissions contract the
 * pool settled under (`emissionsSourceAt`), keyed by lowercase address. The
 * pool also lists the current, unfinished epoch: each source keeps its own
 * clock, so a pair counts once its epoch ended there (`currentEpoch` is the
 * registry's current source's). An unreadable answer fails the pool rather
 * than hide those rewards.
 */
async function unpulledPairs(
  ctx: AntsContext, pool: string, current: string, currentEpoch: number,
): Promise<{ listed: ColonyEmissionsPull[]; clocks: Map<string, number> }> {
  const [count, sourceCount] = await Promise.all([
    readEach(ctx, pool, 'unpulledEpochCount', [[]]).then(([value]) => value!),
    readEach(ctx, pool, 'emissionsSourceCount', [[]]).then(([value]) => value!),
  ]);
  if (count > BigInt(MAX_UNPULLED)) throw new Error(`Colony pool ${pool}: lists ${count} unpulled epochs, more than any real schedule.`);
  if (sourceCount > BigInt(MAX_UNPULLED)) throw new Error(`Colony pool ${pool}: lists ${sourceCount} emissions contracts, more than any real registry.`);
  const [entries, sourceEntries] = await Promise.all([
    multicallRead(ctx.provider(), Array.from({ length: Number(count) }, (_, index) => ({
      target: pool, iface: EPOCH_READS, method: 'unpulledEpochAt', args: [index],
    }))),
    multicallRead(ctx.provider(), Array.from({ length: Number(sourceCount) }, (_, index) => ({
      target: pool, iface: EPOCH_READS, method: 'emissionsSourceAt', args: [index],
    }))),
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
  const earlier = [...new Set([...sources, ...listed.map((pull) => pull.source)])].filter((source) => source !== current);
  const reads = await multicallRead(ctx.provider(), earlier.map((source) => ({ target: source, iface: EMISSIONS_READS, method: 'currentEpoch', args: [] })));
  const clocks = new Map<string, number>([[current, currentEpoch]]);
  earlier.forEach((source, index) => {
    const epoch: unknown = reads[index]?.[0];
    if (typeof epoch !== 'bigint') throw new Error(`Emissions contract ${source}: currentEpoch unavailable.`);
    if (epoch > BigInt(MAX_UNPULLED)) throw new Error(`Emissions contract ${source}: reports epoch ${epoch}, more than any real schedule.`);
    clocks.set(source, Number(epoch));
  });
  return { listed: dedupePulls(listed.filter((pull) => pull.epoch < clocks.get(pull.source)!)), clocks };
}

/** `pulls` once each, by source then epoch. */
function dedupePulls(pulls: ColonyEmissionsPull[]): ColonyEmissionsPull[] {
  const unique = new Map(pulls.map((pull) => [`${pull.source}:${pull.epoch}`, pull]));
  return [...unique.values()].sort((a, b) => (a.source === b.source ? a.epoch - b.epoch : a.source < b.source ? -1 : 1));
}

/** What a pull of the pool's emissions credits the connected wallet outright (`antsOwed`), whatever its weight. */
interface OutrightRoles {
  /** The operator fee of every rewarded epoch. */
  fee: boolean;
  /** The reward of every epoch nobody has weight in. */
  remainder: boolean;
}

async function outrightRoles(ctx: AntsContext, pool: string): Promise<OutrightRoles> {
  const methods = ['operatorFeeBps', 'operatorFeeRecipient', 'remainderRecipient'];
  const [feeBps, feeRecipient, remainderRecipient] = (await multicallRead(ctx.provider(), methods.map((method) => ({ target: pool, iface: EPOCH_READS, method, args: [] }))))
    .map((result, index) => {
      // Unreadable recipients fail the pool: they must never read as "not this wallet".
      if (result?.[0] === undefined || result[0] === null) throw new Error(`Colony pool ${pool}: ${methods[index]} unavailable.`);
      return result[0];
    });
  const isWallet = (recipient: unknown): boolean => typeof recipient === 'string' && recipient.toLowerCase() === ctx.address.toLowerCase();
  return { fee: typeof feeBps === 'bigint' && feeBps > 0n && isWallet(feeRecipient), remainder: isWallet(remainderRecipient) };
}

/**
 * The pulls worth making, as the Mac app reads them (Rewards.swift):
 * - a pair the pool lists (`listed`) in an epoch somebody read here has weight
 *   in, unless its source shows no seller reward for it (the pull would only
 *   spend gas).
 * - a pull that credits the wallet outright: when it takes the operator fee,
 *   every listed pair and every finished epoch of the current source
 *   (`scanned`); when it is the remainder recipient, those of the scanned
 *   epochs nobody has weight in.
 * A listed pair whose reward can't be read is kept, so the pull can say why;
 * a scanned epoch the pool doesn't list counts only on a reward read as
 * positive. Each pair's reward is read once, in one batched read across sources.
 */
async function pullablePairs(
  ctx: AntsContext, pool: string, listed: ColonyEmissionsPull[], weighted: Set<number>, scanned: ColonyEmissionsPull[], roles: OutrightRoles,
): Promise<ColonyEmissionsPull[]> {
  const earned = listed.filter((pull) => weighted.has(pull.epoch));
  const outright = dedupePulls([...(roles.fee ? listed : []), ...(roles.fee || roles.remainder ? scanned : [])]);
  const candidates = dedupePulls([...earned, ...outright]);
  const pending = await multicallRead(ctx.provider(), candidates.map(({ source, epoch }) => ({
    target: source, iface: EMISSIONS_READS, method: 'pendingEmissions', args: [pool, [epoch]],
  })));
  const key = (pull: ColonyEmissionsPull) => `${pull.source}:${pull.epoch}`;
  const rewards = new Map<string, bigint>();
  candidates.forEach((pull, index) => {
    const seller: unknown = pending[index]?.[0];
    if (typeof seller === 'bigint') rewards.set(key(pull), seller);
  });
  const isListed = new Set(listed.map(key));
  const worthPulling = (pull: ColonyEmissionsPull): boolean => {
    const reward = rewards.get(key(pull));
    return reward === undefined ? isListed.has(key(pull)) : reward > 0n;
  };
  let credited = outright.filter(worthPulling);
  if (!roles.fee) {
    const totals = await readEach(ctx, pool, 'epochTotalWeight', credited.map((pull) => [pull.epoch]));
    credited = credited.filter((_, index) => totals[index] === 0n);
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
      // Claimed USDC stays claimed: report the ANTS failure as its own step rather than fail the whole claim.
      if (hashes.length === 0) throw error;
      await report(`ANTS not claimed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (hashes.length === 0) {
    throw new Error(antsOpen ? 'Nothing to claim from this colony pool' : 'Nothing to claim yet: this pool\'s ANTS stay owed until ANTS transfers open');
  }
  return { hashes };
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
  const stack = await ctx.stack();
  let view = await readColonyPool(ctx, address, stack);
  if (view.pulls.length > 0) {
    // The pool holds no ANTS for an epoch until someone pulls its emissions (anyone may; repeats are no-ops),
    // from each emissions contract that holds them. A pull can fail (e.g. the seller reward is still locked);
    // the funded epochs are claimed anyway.
    const current = stack.registryPointers.emissions.toLowerCase();
    for (const [source, sourceEpochs] of epochsBySource(view.pulls)) {
      for (const batch of epochBatches(sourceEpochs)) {
        try {
          const hash = source === current
            ? await pool.claimEpochEmissions(signer, batch)
            : await pool.claimEpochEmissionsFrom(signer, source, batch);
          hashes.push(hash);
          await report(source === current ? 'Colony pool emissions pulled for finished epochs' : 'Colony pool emissions pulled from an earlier emissions contract', hash);
        } catch (error) {
          await report(`Colony pool emissions not pulled yet: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    // Claim from what the pool holds now: the pulls funded epochs and credited what it owes outright.
    view = await readColonyPool(ctx, address, stack);
  }
  // Until ANTS transfers open, the pool keeps what it owes: say so rather than send claims that revert.
  const antsOpen = await pool.antsTransferable().catch(() => true);
  if (!antsOpen) {
    if (view.antsEpochs.length > 0 || (view.workerAnts?.length ?? 0) > 0 || view.outrightAnts !== undefined) {
      await report('ANTS stay owed in the colony pool until ANTS transfers open; claim them then');
    }
    return false;
  }
  for (const batch of epochBatches(view.antsEpochs)) {
    const hash = await pool.claimAnts(signer, batch);
    hashes.push(hash);
    await report('ANTS claimed from the colony pool', hash);
  }
  // Each linked Mac's own older ANTS: the pool pays them only to its payout, this wallet.
  for (const linked of view.workerAnts ?? []) {
    for (const batch of epochBatches(linked.antsEpochs)) {
      const hash = await pool.claimAntsFor(signer, linked.worker, batch);
      hashes.push(hash);
      await report(`ANTS a linked Mac (${linked.worker.slice(0, 10)}…) earned before its link claimed to this wallet`, hash);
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
function epochsBySource(pulls: ColonyEmissionsPull[]): Map<string, number[]> {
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
  // The code only proves its own format: check that it names a colony pool before sending anything,
  // since a call to an account without code succeeds and would link nothing.
  if (await ctx.provider().getCode(authorization.pool) === '0x') throw new Error(`${authorization.pool} is not a contract, so this link code is not for a colony pool`);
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
    // A read can lag (or fail on) a load-balanced RPC right after the confirmed transaction, so give it a few tries.
    let recorded: string | null = null;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < PAYOUT_READ_ATTEMPTS && !isPayout(recorded); attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, PAYOUT_READ_RETRY_MS));
      try {
        recorded = await pool.payoutOf(authorization.worker);
        lastError = null;
      } catch (error) {
        lastError = error;
      }
    }
    if (!isPayout(recorded)) {
      throw new Error(recorded === null
        ? `Could not read the Mac's payout after the link confirmed (${lastError instanceof Error ? lastError.message : String(lastError)}); submit the same code again to finish`
        : `The colony pool did not record this wallet for the Mac (it pays ${recorded})`);
    }
    await report('Mac linked: its earnings now pay to this wallet', hash);
  }
  // The link is on-chain either way; a failed save only means a restart forgets the pool (until it is
  // configured) or the Mac (whose ANTS from before the link this wallet then can't see here).
  try {
    if (!ctx.colonyPoolAddresses().includes(authorization.pool.toLowerCase())) await ctx.rememberColonyPool(authorization.pool);
    await ctx.rememberColonyPoolWorker(authorization.pool, authorization.worker);
  } catch (error) {
    await report(`Could not save the colony pool for later sessions: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { hash, pool: authorization.pool, worker: authorization.worker };
}

/** Stop showing a colony pool linked from this dashboard (e.g. one that can no longer be read). */
export async function forgetColonyPool(ctx: AntsContext, request: ColonyPoolForgetRequest): Promise<{ pool: string }> {
  if (!request?.pool || !/^0x[0-9a-fA-F]{40}$/.test(request.pool)) throw new Error('Name the colony pool to forget');
  await ctx.forgetColonyPool(request.pool);
  return { pool: request.pool.toLowerCase() };
}
