// An agent tops up a gateway API key with x402, settled by the Antseed network with no facilitator.
//
// Runs in cli mode: the buyer is its own `antseed buyer start` process, and the scenario starts a real
// `antseed gateway start --no-buyer` on it (the gateway's default `--x402-facilitator network`). It creates a key with
// its own buyer wallet and `--allow-topup`, then acts as an agent with a fresh wallet holding USDC: POST /v1/key/topup,
// read the 402's PAYMENT-REQUIRED, sign the EIP-3009 transferWithAuthorization it asks for, and send it back as
// PAYMENT-SIGNATURE. The gateway records it and hands it to the buyer (/_antseed/deposits/transfer), which offers it to
// the seller; the seller submits the transfer into the key's wallet, and the buyer's ordinary sweep deposits it, for the
// relay's fee. The gateway answers from the chain: 200 once the transfer landed, or 202 until then (sent again for the result).
//
// Checks on-chain: the agent paid exactly the amount, the key's wallet holds nothing afterwards (the buyer's hot wallet
// never keeps funds), its credits grew by the amount less the relay fee, and the seller earned that fee. A second top-up
// past the wallet's credit limit is refused with the most it can take, before anything moves, and a replayed payment
// answers from its record: settled once, credited and charged once.
import { join } from 'node:path';
import { Contract, JsonRpcProvider, Wallet, hexlify, randomBytes } from 'ethers';
import { cliArgs, cliNodeEnv, spawnCliNode, stopWithGrace, waitForCliReady } from '../../lib/cli-node.mjs';
import { freePort } from '../../lib/env.mjs';

export const meta = {
  description: 'An agent pays a gateway key\'s x402 top-up from its own wallet; a seller relays the transfer and the buyer sweeps it into the credits, with no facilitator. The agent pays exactly the amount, the key\'s credits grow by it less the relay fee, the seller earns the fee, an over-limit top-up is refused before anything moves, and a replay settles nothing twice.',
  targets: ['local'],
  covers: [
    'gateway x402 top-up settled by the network (apps/cli/src/gateway/topup-settlement.ts NetworkTopupSettlement, topup-chain.ts)',
    'buyer relayed transfer (apps/cli/src/proxy/deposit-watcher.ts relayTransfer, POST /_antseed/deposits/transfer)',
    'seller transfer relay (packages/node/src/payments/deposit-relayer.ts handleTransferRequest)',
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

const USDC_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address, bytes32) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];
const DEPOSITS_ABI = [
  'function getBuyerBalance(address buyer) external view returns (uint256 available, uint256 reserved, uint256 lastActivityAt)',
  'function getBuyerCreditLimit(address buyer) external view returns (uint256)',
];
const RELAY_ABI = ['function FEE() view returns (uint256)'];

const encodeHeader = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const decodeHeader = (value) => JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));

async function startGateway(tb, port) {
  // The gateway is part of the buyer's CLI: run it from the buyer's checkout (`--buyer-tree`).
  const tree = tb.manifest.trees?.buyer?.path ?? REPO;
  const args = cliArgs(tree, tb.manifest.buyerDir, ['gateway', 'start', '--no-buyer', '--buyer-port', String(tb.manifest.proxyPort), '--port', String(port), '--no-console']);
  args.splice(args.indexOf('--config') + 1, 1, tb.manifest.buyerConfig);
  const gateway = spawnCliNode({ who: 'gateway', args, env: cliNodeEnv(process.env, tb.manifest.home, {}, tree), logPath: join(tb.manifest.dir, 'logs', 'gateway.log') });
  // A run that times out exits without waiting for the scenario's own cleanup: never leave the gateway behind.
  const killOnExit = () => { if (gateway.child.exitCode === null) gateway.child.kill('SIGKILL'); };
  process.once('exit', killOnExit);
  gateway.child.once('exit', () => process.removeListener('exit', killOnExit));
  await tb.event('gateway-start', { port, logPath: gateway.logPath });
  try {
    await waitForCliReady(gateway, () => fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(2_000) }).then((reply) => reply.status > 0, () => false), { timeoutMs: GATEWAY_READY_MS, intervalMs: 300 });
  } catch (error) {
    await stopWithGrace(gateway.child, { graceMs: 15_000 });
    throw error;
  }
  gateway.stopCapture();
  return gateway;
}

async function signPayment(agent, required, accepted) {
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: agent.address,
    to: accepted.payTo,
    value: accepted.amount,
    validAfter: String(now - 60),
    // As x402 clients sign: valid for the 402's maxTimeoutSeconds.
    validBefore: String(now + accepted.maxTimeoutSeconds),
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
  // It prints the key's secret: kept out of the run's recorded events.
  // No identity name: the CLI picks an unused one, so a rerun on a kept testbench gets its own wallet.
  const created = await tb.cli(['gateway', 'key', 'create', '--label', 'Agent', '--new-identity', '--allow-topup', '--json'], { timeoutMs: 60_000, secret: true });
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
    // A payment still open answers 202; the same payment sent again answers it.
    let paid = await topup('3', payment.header);
    let pendingAnswers = 0;
    while (paid.status === 202 && pendingAnswers < 10) {
      pendingAnswers++;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      paid = await topup('3', payment.header);
    }
    const latencyMs = Date.now() - started;
    const paidBody = await paid.json().catch(() => null);
    tb.metric('topupLatencyMs', latencyMs);
    tb.metric('topupPendingAnswers', pendingAnswers);
    tb.check('the paid top-up answers 200 with the transfer\'s transaction', paid.status === 200 && /^0x[0-9a-fA-F]{64}$/.test(paidBody?.data?.transaction ?? '') && paidBody.data.credits_available === 'within about a minute', { status: paid.status, body: paidBody, latencyMs, pendingAnswers });
    const fundingTx = await provider.getTransactionReceipt(paidBody.data.transaction);
    const usdcEvents = (fundingTx?.logs ?? [])
      .filter((log) => log.address.toLowerCase() === tb.contracts.usdc.toLowerCase())
      .map((log) => { try { return usdc.interface.parseLog(log); } catch { return null; } })
      .filter(Boolean);
    const sameAddress = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
    const usedHere = usdcEvents.some((event) => event.name === 'AuthorizationUsed' && sameAddress(event.args.authorizer, agent.address) && sameAddress(event.args.nonce, payment.authorization.nonce));
    const paidHere = usdcEvents.some((event) => event.name === 'Transfer' && sameAddress(event.args.from, agent.address) && sameAddress(event.args.to, wallet) && event.args.value === TOPUP_MICROS);
    tb.check('the transaction the gateway names used the agent\'s authorization and paid the key\'s wallet the top-up', fundingTx?.status === 1 && usedHere && paidHere, { transaction: paidBody.data.transaction, usedHere, paidHere });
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

    // 4. A replay of the settled payment answers from its record: the same settlement, nothing moved again.
    const replay = await topup('3', payment.header);
    const replayBody = await replay.json().catch(() => null);
    tb.check('a replayed payment answers 200 with the same transaction', replay.status === 200 && replayBody?.data?.transaction === paidBody.data.transaction, { status: replay.status, body: replayBody });
    tb.check('a replay credits nothing and charges nothing', (await deposits.getBuyerBalance(wallet)).available === after.credits && (await usdc.balanceOf(agent.address)) === after.agent, { credits: String(after.credits) });
    const keyInfo = await fetch(`http://127.0.0.1:${gatewayPort}/v1/key`, { headers: { authorization: `Bearer ${apiKey}` } }).then((reply) => reply.json()).catch(() => null);
    const toppedUp = (keyInfo?.data ?? keyInfo)?.usage?.topped_up_usd;
    tb.check('the key counts the top-up once', toppedUp === '3.000000', { toppedUp });
  } finally {
    if (gateway) await stopWithGrace(gateway.child, { graceMs: 15_000 });
    provider.destroy();
  }
}
