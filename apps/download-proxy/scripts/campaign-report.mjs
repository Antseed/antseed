#!/usr/bin/env node
/**
 * What each campaign brought: wallets, how many deposited and paid, and USDC
 * deposited and spent since each wallet's claim. Read-only: it takes the claims
 * exported from GA4 (see README) and reads public event logs on Base.
 *
 *   node scripts/campaign-report.mjs claims.csv [--json] [--rpc <url>] [--block-range <n>]
 *
 * claims.csv has the columns wallet, campaign_code and date, as GA4 exports them.
 *
 * The default public node keeps about a month of history. For older claims use
 * a node with the full history, e.g. --rpc https://base.gateway.tenderly.co
 * --block-range 10000.
 *
 * "Spent" is what AntseedChannels settled for the wallet, so requests in an
 * open channel count once the seller settles. Deposits can be withdrawn; spend
 * cannot. Amounts are USDC base units (bigint) until they are printed.
 */
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {id, zeroPadValue} from 'ethers';
import {DEPLOYED_CONTRACT_ADDRESSES} from '../../../packages/node/src/payments/generated-contract-addresses.ts';

const {depositsContractAddress: DEPOSITS, channelsContractAddress: CHANNELS} = DEPLOYED_CONTRACT_ADDRESSES['base-mainnet'];
const DEPOSITED = id('Deposited(address,uint256)');
const SETTLED = id('ChannelSettled(bytes32,address,address,uint128,uint128,uint128,uint256,bytes)');
const DEFAULT_RPC = 'https://base-rpc.publicnode.com';
const DEFAULT_BLOCK_RANGE = 50_000;
const WALLETS_PER_CALL = 100;
/** The same pattern as src/claim.ts. It also leaves out GA4's `(not set)` and `(other)`. */
const CAMPAIGN_CODE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * Claims from the CSV, the first one per wallet. Dates are days in the GA4
 * property's time zone, so each counts from a day earlier, to miss nothing: a
 * code is only saved for a new wallet, which has no activity before its claim.
 * Rows without a wallet or a code (GA4's totals, `(other)`, `(not set)`) are skipped and
 * returned as `skipped`.
 */
export function parseClaims(csv) {
  const lines = csv.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.split(',').map((cell) => cell.trim().replace(/^"|"$/g, '')));
  const header = (lines.shift() ?? []).map((name) => name.toLowerCase().replace(/[ _]+/g, ' '));
  const [wallet, code, date] = ['wallet', 'campaign code', 'date'].map((name) => header.indexOf(name));
  if (wallet < 0 || code < 0 || date < 0) throw new Error('the CSV needs the columns wallet, campaign_code and date');
  const first = new Map();
  let skipped = 0;
  for (const cells of lines) {
    const address = (cells[wallet] ?? '').toLowerCase();
    const day = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(cells[date] ?? '');
    if (!/^0x[0-9a-f]{40}$/.test(address) || !CAMPAIGN_CODE_RE.test(cells[code] ?? '') || !day) {
      skipped += 1;
      continue;
    }
    const claimedAt = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])) / 1000 - 86_400;
    const known = first.get(address);
    if (!known || claimedAt < known.claimedAt) first.set(address, {wallet: address, code: cells[code], claimedAt});
  }
  return {claims: [...first.values()], skipped};
}

/** The n-th 32-byte word of event data. */
const word = (data, n) => BigInt(`0x${data.slice(2 + n * 64, 2 + (n + 1) * 64)}`);
const addressOf = (topic) => `0x${topic.slice(-40)}`;

export function rpcClient(url, fetchImpl = fetch) {
  return async (method, params) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
          signal: AbortSignal.timeout(30_000),
        });
        const body = await response.json();
        if (body.error) throw new Error(body.error.message);
        return body.result;
      } catch (error) {
        if (attempt >= 4) throw new Error(`${method} failed: ${error.message}`);
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }
  };
}

async function blockTime(rpc, number) {
  const block = await rpc('eth_getBlockByNumber', [`0x${number.toString(16)}`, false]);
  if (!block) throw new Error(`block ${number} not found`);
  return Number(block.timestamp);
}

/**
 * The first block at or after a time (seconds), or null when there is none yet.
 * Starts just before where the recent block rate puts it, so it asks for no
 * blocks much older than the claim: public nodes refuse those.
 */
export async function blockAtOrAfter(rpc, time, latest) {
  const newest = await blockTime(rpc, latest);
  if (newest < time) return null;
  const sample = Math.min(latest, 10_000);
  const blocksPerSecond = sample / (newest - await blockTime(rpc, latest - sample));
  let high = latest;
  let step = 10_000;
  let low = Math.max(0, latest - Math.ceil((newest - time) * blocksPerSecond) - step);
  while (low > 0 && await blockTime(rpc, low) >= time) {
    high = low;
    step *= 2;
    low = Math.max(0, high - step);
  }
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (await blockTime(rpc, middle) < time) low = middle + 1;
    else high = middle;
  }
  return low;
}

export async function campaignReport(claims, rpc, blockRange = DEFAULT_BLOCK_RANGE) {
  const wallets = new Map(claims.map((claim) => [claim.wallet, {...claim, deposited: 0n, spent: 0n}]));
  const latest = Number(await rpc('eth_blockNumber', []));
  // Each wallet counts from its own claim; the scan starts at the earliest one.
  const startBlocks = new Map();
  for (const time of new Set(claims.map((claim) => claim.claimedAt))) startBlocks.set(time, await blockAtOrAfter(rpc, time, latest));
  const starts = [...startBlocks.values()].filter((block) => block !== null);

  const add = (log, topicIndex, field, amount) => {
    const entry = wallets.get(addressOf(log.topics[topicIndex]));
    const start = entry && startBlocks.get(entry.claimedAt);
    if (entry && start !== null && Number(log.blockNumber) >= start) entry[field] += amount;
  };
  const all = [...wallets.keys()];
  if (starts.length > 0) {
    for (let from = Math.min(...starts); from <= latest; from += blockRange) {
      const range = {fromBlock: `0x${from.toString(16)}`, toBlock: `0x${Math.min(from + blockRange - 1, latest).toString(16)}`};
      for (let i = 0; i < all.length; i += WALLETS_PER_CALL) {
        const buyers = all.slice(i, i + WALLETS_PER_CALL).map((wallet) => zeroPadValue(wallet, 32));
        const deposits = await rpc('eth_getLogs', [{...range, address: DEPOSITS, topics: [DEPOSITED, buyers]}]);
        for (const log of deposits) add(log, 1, 'deposited', word(log.data, 0));
        const settlements = await rpc('eth_getLogs', [{...range, address: CHANNELS, topics: [SETTLED, null, buyers]}]);
        for (const log of settlements) add(log, 2, 'spent', word(log.data, 1));
      }
    }
  }

  const codes = new Map();
  for (const {code, deposited, spent} of wallets.values()) {
    const row = codes.get(code) ?? {code, wallets: 0, deposited: 0, paid: 0, usdcDeposited: 0n, usdcSpent: 0n};
    row.wallets += 1;
    if (deposited > 0n) row.deposited += 1;
    if (spent > 0n) row.paid += 1;
    row.usdcDeposited += deposited;
    row.usdcSpent += spent;
    codes.set(code, row);
  }
  return [...codes.values()].sort((a, b) => (a.code < b.code ? -1 : 1));
}

export function formatUsdc(units) {
  return `${units / 1_000_000n}.${(units % 1_000_000n).toString().padStart(6, '0')}`;
}

async function main(args) {
  const {values, positionals} = parseArgs({
    args,
    allowPositionals: true,
    options: {json: {type: 'boolean'}, rpc: {type: 'string', default: DEFAULT_RPC}, 'block-range': {type: 'string', default: String(DEFAULT_BLOCK_RANGE)}},
  });
  const blockRange = Number(values['block-range']);
  if (positionals.length !== 1 || !Number.isSafeInteger(blockRange) || blockRange < 1) {
    throw new Error('usage: campaign-report.mjs <claims.csv> [--json] [--rpc <url>] [--block-range <n>]');
  }
  const {claims, skipped} = parseClaims(readFileSync(positionals[0], 'utf8'));
  if (skipped > 0) console.error(`${skipped} row(s) without a wallet, code or date were skipped (totals, or values GA4 withheld)`);
  const rows = (await campaignReport(claims, rpcClient(values.rpc), blockRange))
    .map((row) => ({...row, usdcDeposited: formatUsdc(row.usdcDeposited), usdcSpent: formatUsdc(row.usdcSpent)}));
  if (values.json) console.log(JSON.stringify(rows));
  else console.table(rows);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  });
}
