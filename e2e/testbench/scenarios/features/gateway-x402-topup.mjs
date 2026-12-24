// An agent tops up a gateway API key with x402, settled by the Antseed network with no facilitator.
//
// Runs in cli mode: the buyer is its own `antseed buyer start` process, and the scenario starts a real
// `antseed gateway start --no-buyer` on it (the gateway's default `--x402-facilitator network`). It creates a key with
// its own buyer wallet and `--allow-topup`, then acts as an agent with a fresh wallet holding USDC: POST /v1/key/topup,
// read the 402's PAYMENT-REQUIRED, sign the EIP-3009 transferWithAuthorization it asks for, and send it back as
// PAYMENT-SIGNATURE. The gateway hands it to the buyer (/_antseed/deposits/funded), which offers it with a sweep of the
// same amount to the seller; the seller submits the transfer, then the sweep, and keeps the relay's fee.
//
// Checks on-chain: the agent paid exactly the amount, the key's wallet holds nothing afterwards (the buyer's hot wallet
// never keeps funds), its credits grew by the amount less the relay fee, and the seller earned that fee. A second top-up
// past the wallet's credit limit is refused with the most it can take, before anything moves, and a replayed payment
// credits nothing.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Contract, JsonRpcProvider, Wallet, hexlify, randomBytes } from 'ethers';
import { cliArgs } from '../../lib/cli-node.mjs';
import { cliCommandEnv } from '../../lib/cli-run.mjs';

export const meta = {
  description: 'An agent pays a gateway key\'s x402 top-up from its own wallet; a seller settles it on-chain (transfer, then deposit sweep) with no facilitator. The agent pays exactly the amount, the key\'s credits grow by it less the relay fee, the seller earns the fee, an over-limit top-up is refused before anything moves, and a replay credits nothing.',
  targets: ['local'],
  covers: [
    'gateway x402 top-up settled by the network (apps/cli/src/gateway/topup-settlement.ts networkSettler)',
    'buyer funded sweep (apps/cli/src/proxy/deposit-watcher.ts fundedSweep, POST /_antseed/deposits/funded)',
    'seller funded-sweep relay (packages/node/src/payments/deposit-relayer.ts)',
  ],
};

export const topology = {
  mode: 'cli',
  sellers: [{ id: 'seller', relaySweeps: true }],
};

const REPO = join(import.meta.dirname, '../../../..');
const TOPUP_MICROS = 3_000_000n;
const AGENT_MICROS = 20_000_000n;
const GATEWAY_READY_MS = 60_000;
const TOPUP_TIMEOUT_MS = 150_000;

const USDC_ABI = ['function balanceOf(address) view returns (uint256)', 'function authorizationState(address, bytes32) view returns (bool)'];
const DEPOSITS_ABI = [
  'function getBuyerBalance(address buyer) external view returns (uint256 available, uint256 reserved, uint256 lastActivityAt)',
  'function getBuyerCreditLimit(address buyer) external view returns (uint256)',
];
const RELAY_ABI = ['function FEE() view returns (uint256)'];

const encodeHeader = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const decodeHeader = (value) => JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startGateway(tb, port) {
  const logPath = join(tb.manifest.dir, 'logs', 'gateway.log');
  const log = createWriteStream(logPath, { flags: 'a' });
  const args = cliArgs(REPO, tb.manifest.buyerDir, ['gateway', 'start', '--no-buyer', '--buyer-port', String(tb.manifest.proxyPort), '--port', String(port), '--no-console']);
  args.splice(args.indexOf('--config') + 1, 1, tb.manifest.buyerConfig);
  const child = spawn(process.execPath, args, { env: cliCommandEnv(process.env, tb.manifest.home, { ANTSEED_DEBUG: '1' }), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  await tb.event('gateway-start', { port, logPath });
  const deadline = Date.now() + GATEWAY_READY_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`gateway exited with ${child.exitCode} before it was ready (see ${logPath})`);
    const ready = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(2_000) }).then((reply) => reply.status > 0, () => false);
    if (ready) return { child, logPath };
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  }
  child.kill('SIGTERM');
  throw new Error(`gateway did not listen on ${port} within ${GATEWAY_READY_MS} ms (see ${logPath})`);
}

async function stopGateway(gateway) {
  if (!gateway || gateway.child.exitCode !== null) return;
  const exited = new Promise((resolveExit) => gateway.child.once('exit', resolveExit));
  gateway.child.kill('SIGTERM');
  const timer = setTimeout(() => gateway.child.kill('SIGKILL'), 15_000);
  await exited;
  clearTimeout(timer);
}

async function signPayment(agent, required, accepted) {
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: agent.address,
    to: accepted.payTo,
    value: accepted.amount,
    validAfter: String(now - 60),
    validBefore: String(now + 600),
    nonce: hexlify(randomBytes(32)),
  };
  const chainId = Number(String(accepted.network).split(':')[1]);
  const signature = await agent.signTypedData(
    { name: accepted.extra.name, version: accepted.extra.version, chainId, verifyingContract: accepted.asset },
    {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    authorization,
  );
  return { header: encodeHeader({ x402Version: 2, resource: required.resource, accepted, payload: { signature, authorization } }), authorization };
}

export async function run(tb) {
  const seller = tb.seller(tb.sellers[0].id);
  const provider = new JsonRpcProvider(tb.rpcUrl, undefined, { staticNetwork: true });
  const usdc = new Contract(tb.contracts.usdc, USDC_ABI, provider);
  const deposits = new Contract(tb.contracts.deposits, DEPOSITS_ABI, provider);
  const fee = await new Contract(tb.contracts.depositRelay, RELAY_ABI, provider).FEE();

  // The skill's key: its own buyer wallet, top-ups allowed.
  const created = await tb.cli(['gateway', 'key', 'create', '--label', 'Agent', '--new-identity', 'agent', '--allow-topup', '--json'], { timeoutMs: 60_000 });
  tb.check('gateway key create --new-identity --allow-topup exits 0', created.code === 0 && created.json?.apiKey && created.json?.identityAddress, { code: created.code, stderr: created.stderr.slice(-600) });
  const apiKey = created.json.apiKey;
  const wallet = created.json.identityAddress;

  const agent = Wallet.createRandom();
  await tb.mintUsdc(agent.address, AGENT_MICROS);

  const gatewayPort = await freePort();
  let gateway = null;
  try {
    gateway = await startGateway(tb, gatewayPort);
    const topup = (amountUsd, paymentHeader) => fetch(`http://127.0.0.1:${gatewayPort}/v1/key/topup`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...(paymentHeader ? { 'payment-signature': paymentHeader } : {}) },
      body: JSON.stringify({ amount_usd: amountUsd }),
      signal: AbortSignal.timeout(TOPUP_TIMEOUT_MS),
    });

    // 1. The challenge names the key's wallet and the amount.
    const challenge = await topup('3');
    const requiredHeader = challenge.headers.get('payment-required');
    tb.check('POST /v1/key/topup without a payment answers 402 with PAYMENT-REQUIRED', challenge.status === 402 && Boolean(requiredHeader), { status: challenge.status, body: (await challenge.text()).slice(0, 400) });
    const required = decodeHeader(requiredHeader);
    const [accepted] = required.accepts;
    tb.check('the 402 asks for the amount, paid to the key\'s wallet in the chain\'s USDC', accepted.amount === String(TOPUP_MICROS) && accepted.payTo.toLowerCase() === wallet.toLowerCase() && accepted.asset.toLowerCase() === tb.contracts.usdc.toLowerCase(), accepted);

    // 2. The agent pays; the network settles it.
    const before = { agent: await usdc.balanceOf(agent.address), seller: await usdc.balanceOf(seller.address), credits: (await deposits.getBuyerBalance(wallet)).available };
    const payment = await signPayment(agent, required, accepted);
    const started = Date.now();
    const paid = await topup('3', payment.header);
    const latencyMs = Date.now() - started;
    const paidBody = await paid.json().catch(() => null);
    tb.metric('topupLatencyMs', latencyMs);
    tb.check('the paid top-up answers 200 with the funding transaction, credits within seconds', paid.status === 200 && /^0x[0-9a-fA-F]{64}$/.test(paidBody?.data?.transaction ?? '') && paidBody.data.credits_available === 'within seconds', { status: paid.status, body: paidBody, latencyMs });
    tb.check('the agent\'s authorization is used on-chain when the gateway answers', await usdc.authorizationState(agent.address, payment.authorization.nonce), payment.authorization.nonce);

    const expectedCredits = before.credits + TOPUP_MICROS - fee;
    await tb.waitFor(async () => (await deposits.getBuyerBalance(wallet)).available === expectedCredits, 'the sweep to credit the key\'s wallet', { timeoutMs: 60_000 });
    const after = { agent: await usdc.balanceOf(agent.address), seller: await usdc.balanceOf(seller.address), credits: (await deposits.getBuyerBalance(wallet)).available, wallet: await usdc.balanceOf(wallet) };
    tb.check('the agent paid exactly the top-up', before.agent - after.agent === TOPUP_MICROS, { before: String(before.agent), after: String(after.agent) });
    tb.check('the key\'s credits grew by the top-up less the relay fee', after.credits - before.credits === TOPUP_MICROS - fee, { before: String(before.credits), after: String(after.credits), fee: String(fee) });
    tb.check('the seller earned the relay fee', after.seller - before.seller === fee, { before: String(before.seller), after: String(after.seller), fee: String(fee) });
    tb.check('the key\'s hot wallet holds no USDC afterwards', after.wallet === 0n, String(after.wallet));

    // 3. Past the credit limit: refused with the most the wallet takes, before anything moves.
    const limit = await deposits.getBuyerCreditLimit(wallet);
    const overMicros = limit - after.credits + 1_000_000n;
    const overUsd = String(Number(overMicros) / 1_000_000);
    const overChallenge = await topup(overUsd);
    tb.check('an over-limit top-up still gets its 402 challenge', overChallenge.status === 402, { status: overChallenge.status, amountUsd: overUsd });
    const overRequired = decodeHeader(overChallenge.headers.get('payment-required'));
    const overPayment = await signPayment(agent, overRequired, overRequired.accepts[0]);
    const refused = await topup(overUsd, overPayment.header);
    const refusedBody = await refused.json().catch(() => null);
    const refusedError = JSON.stringify(refusedBody ?? {});
    tb.check('an over-limit payment is refused with credit_limit_exceeded and the most the wallet can take', refused.status === 402 && /credit_limit_exceeded/.test(refusedError) && /at most \$/.test(refusedError), { status: refused.status, body: refusedBody, limit: String(limit), credits: String(after.credits) });
    tb.check('the refused authorization was never used', !(await usdc.authorizationState(agent.address, overPayment.authorization.nonce)), overPayment.authorization.nonce);
    tb.check('the agent kept its USDC after the refusal', (await usdc.balanceOf(agent.address)) === after.agent, String(after.agent));

    // 4. A replay of the settled payment credits nothing.
    const replay = await topup('3', payment.header);
    const replayBody = await replay.json().catch(() => null);
    tb.check('a replayed payment is refused with payment_already_used', replay.status === 402 && /^payment_already_used/.test(replayBody?.error ?? ''), { status: replay.status, body: replayBody });
    tb.check('a replay credits nothing and charges nothing', (await deposits.getBuyerBalance(wallet)).available === after.credits && (await usdc.balanceOf(agent.address)) === after.agent, { credits: String(after.credits) });
  } finally {
    await stopGateway(gateway);
    provider.destroy();
  }
}
