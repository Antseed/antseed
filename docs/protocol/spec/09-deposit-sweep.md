# 09 — Deposit Sweep Protocol

Decentralized gasless funding of a buyer's `AntseedDeposits` balance. The buyer
hot wallet does not need ETH for the relayed sweep. USDC arriving at the hot
wallet (QR deposits, onramp deliveries) is moved into the deposits contract by
**permissionless relayers** (sellers by default), compensated by a fixed USDC
fee taken from the swept amount. No centralized paymaster, bundler, or relayer
service is involved.

## On-chain component

`AntseedDepositRelay` (stateless periphery, swappable tier — holds no funds
between transactions, no owner, no tunable parameters):

```
sweepDeposit(
  address from, uint256 amount,
  uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes sig3009
)
```

1. Pulls `amount` USDC from `from` via EIP-3009 `receiveWithAuthorization`
   (`to` is pinned to the relay contract, so only the relay can redeem the
   authorization; the 3009 nonce makes it single-use).
2. Credits `amount - FEE` to the **buyer's** `AntseedDeposits` balance via
   `deposit(from, amount - FEE)` — the swept tokens move from the hot wallet
   through the relay into contract custody. Requires `amount > FEE`, and mirrors both Deposits
   guards with clear errors for simulating relayers: a first-time buyer's net
   must clear `MIN_BUYER_DEPOSIT`, and the credited balance must not exceed
   `getBuyerCreditLimit(from)`. Buyers should size sweeps to their remaining
   credit-limit headroom (the CLI clamps automatically).
3. Transfers the fixed `FEE` to `msg.sender`.

`FEE` is a `uint256 public immutable` constructor parameter (deployed at
50,000 base units = $0.05). **Single-signature consent:** signing an EIP-3009
authorization addressed to the relay contract is consent to its public,
immutable terms — there is no separate fee signature, and no governance that
could change the fee after a user signed. (A tunable cap was rejected:
relayers always claim the maximum, so a cap IS the fee.) Changing the fee
means deploying a new relay at a new address; outstanding authorizations to
the old address keep the old terms.

Any failure reverts the whole transaction: funds never leave the buyer wallet
on a failed sweep. Front-running is harmless by design — a front-runner can
only execute the identical sweep and claim the fee; the buyer outcome is
unchanged.

## Message Types (0xA0-0xAF)

| Hex  | Name         | Direction        | Purpose |
|------|--------------|------------------|---------|
| 0xA0 | SweepRequest | Buyer -> Relay-capable peers | Broadcast a signed sweep for relayers to submit |
| 0xA1 | SweepReceipt | Relayer -> Buyer | Optional progress report, correlated by the 3009 nonce |

Payloads are UTF-8 JSON (like the payment protocol), capped at **8 KiB**.
uint256 values are decimal strings; addresses, bytes32 values, and signatures
are 0x-prefixed hex strings. Receivers MUST validate every field (shape,
length, version) — payloads are untrusted peer input.

### SweepRequest (0xA0)

| Field        | Type   | Description |
|--------------|--------|-------------|
| version      | number | Always `1` |
| evmChainId   | number | EVM chain the sweep targets (e.g. 8453) |
| relayAddress | string | `AntseedDepositRelay` the buyer signed against |
| from         | string | Buyer hot wallet (source and credited account) |
| amount       | string | Total USDC pulled via EIP-3009, base units (uint256 decimal) |
| validAfter   | number | EIP-3009 window start, unix seconds (exclusive) |
| validBefore  | number | EIP-3009 window end, unix seconds (exclusive) |
| nonce        | string | EIP-3009 nonce (bytes32 hex); correlation key |
| sig3009      | string | 65-byte buyer signature over `ReceiveWithAuthorization` |
| funding      | object | Optional. A third party's transfer into `from` to submit first (see Funded sweeps) |

### SweepReceipt (0xA1)

| Field     | Type   | Description |
|-----------|--------|-------------|
| version   | number | Always `1` |
| authNonce | string | The SweepRequest's 3009 nonce |
| status    | string | `submitted` \| `funded` \| `confirmed` \| `rejected` |
| txHash    | string | Optional transaction hash (bytes32 hex) |
| fundingTxHash | string | Funded sweeps: the funding transfer's transaction hash, on every receipt after it mined |
| reason    | string | Optional human-readable rejection reason (≤256 chars) |

Receipts are informational only. The buyer's source of truth is its on-chain
Deposits balance; there is no response requirement, and buyers MUST tolerate
receiving no receipts at all.

## Typed data

The buyer signs exactly one thing — the EIP-3009 authorization on the USDC
domain (verified against the deployed token; Base mainnet is
`{name: "USD Coin", version: "2"}`):

```
ReceiveWithAuthorization(address from,address to,uint256 value,
  uint256 validAfter,uint256 validBefore,bytes32 nonce)
```

`to` MUST be the relay contract address. Because the authorization binds
from/to/amount/validity/nonce and the relay's terms (FEE) are immutable,
addressing it to the relay is complete consent — no second signature exists.

## Relayer behavior (sellers, opt-out)

Sellers that support deposit sweeps MUST announce the peer metadata capability
`payments.relays-sweeps.v1`. Sellers set this capability only when the relayer
is enabled and the configured chain has a deposit relay address. Buyers MUST
target sweep broadcasts only to peers that announce this capability.

On `SweepRequest`, in order:

1. Drop unless `evmChainId` and `relayAddress` match the relayer's **own**
   configuration — never submit to a peer-supplied contract address.
2. Drop already-seen nonces (bounded LRU) and enforce per-peer rate limits
   (default 6/min) and a global in-flight cap (default 2).
3. Verify the 3009 signature locally and check the validity window.
4. Simulate the call (`eth_estimateGas`); reject on any revert.
5. Accept when `FEE - estimatedGasCostUsdc >= relayer.minProfitBaseUnits`
   (default `"0"`; may be negative to relay at a loss, e.g. local testing
   where anvil's gas price dwarfs the fee).
6. Submit with the seller wallet; report `submitted` → `confirmed`/`rejected`.

Losing the submission race (3009 nonce already consumed by another relayer) is
normal: log and move on. The relayer is enabled by default for sellers and
disabled with `relayer.enabled: false`.

## Funded sweeps

A funded sweep lands a third party's payment and its sweep together. The gateway uses it to settle
x402 top-ups of an API key without a facilitator: the payer signs a standard x402 `exact` payment
(an EIP-3009 `transferWithAuthorization` to the buyer's wallet), and the buyer adds a sweep of the
same amount.

`funding` carries the payer's authorization:

| Field       | Type   | Description |
|-------------|--------|-------------|
| from        | string | The payer |
| value       | string | USDC base units; MUST equal the sweep's `amount` |
| validAfter  | number | EIP-3009 window start, unix seconds (exclusive) |
| validBefore | number | EIP-3009 window end, unix seconds (exclusive) |
| nonce       | string | The payer's EIP-3009 nonce (bytes32 hex) |
| signature   | string | 65-byte ECDSA, or 1 byte to 2 KiB that a smart account approves (ERC-1271) |

The transfer's recipient is the sweep's `from`; it is not sent, because the signature fixes it.
Whoever submits the transfer, a front-runner included, can only move the payer's USDC into the
buyer's wallet.

Sellers that relay funded sweeps MUST also announce `payments.relays-funded-sweeps.v1`, and buyers
MUST offer a sweep with `funding` only to peers that announce it. On a funded sweep the relayer,
after steps 1–3 above:

1. Rejects funding whose `value` differs from `amount`, or whose window has not opened or closes
   within 30 seconds.
2. Simulates the transfer (USDC's `transferWithAuthorization` with a `bytes` signature). The sweep
   itself cannot be simulated before the buyer holds the USDC, so the relayer checks the relay's
   deposit guards for `amount - FEE` with view calls, and prices the transfer's gas plus a fixed
   bound for the sweep against the one `FEE`.
3. Reports `submitted`, sends the transfer and waits for it to mine, reports `funded` with
   `fundingTxHash`, then sends the sweep and reports `confirmed`.

Each write, the transfer and the sweep, stays within the gas price at which the one `FEE` stops
covering both: it is not sent when gas already costs more, nor when the base fee cannot be read to
check, and its speed-ups stop there.

A sweep that fails after the transfer mined is reported `rejected` with `fundingTxHash`. The USDC
then waits in the buyer's wallet, where the buyer's next ordinary sweep moves it; a buyer whose
automatic sweeps are off keeps watching its wallet after a funded sweep until then.

A receipt is never proof the payment landed, and neither is the payer's consumed nonce alone (a
cancelled authorization consumes it too). The buyer accepts a payment as landed only for a
successful transaction in which USDC emitted `AuthorizationUsed(payer, nonce)` and
`Transfer(payer, buyer, value)`. A relayer's `fundingTxHash` only says where to look first; without
it, the buyer finds the transaction through USDC's `AuthorizationUsed` logs.

A buyer reports a funded sweep it offered as failed, with nothing charged, only when every relayer
it offered it to explicitly rejected it before reporting `submitted`. A relayer that stayed silent
may still send it, and one that reported `submitted` may have, even if it later reports `rejected`:
the transfer can land until the payer's `validBefore`. The buyer reports such a payment pending,
not failed, and answers the same payment offered again from the chain instead of offering it again:
landed (the proof above), used without paying the buyer (a transaction in which USDC used the nonce
with no such transfer), still pending (including a used nonce whose transaction the logs do not show
yet), or, after `validBefore` with the nonce unused, never to land. Asked only to check, it offers
nothing and answers only for payments it offered.

So that the ordinary sweep can always take what a failed funded sweep leaves, a buyer offers a
funded sweep only when `amount` covers `FEE` plus the deposits contract's minimum first deposit,
even when it already holds credits. It also offers one only while the payer's authorization has
more than the relayer's 30 seconds left, plus the time it needs to offer it.

## Buyer dispatch strategy (sequential offers)

Broadcasting one sweep to every relay-capable peer simultaneously makes
relayers race the same 3009 nonce: exactly one submission lands and every
other relayer burns gas on a reverted transaction. Buyers SHOULD instead offer
a sweep to candidate relayers **one at a time**:

1. Shuffle the connected relay-capable peers so no relayer always gets first
   refusal.
2. Send the `SweepRequest` to one peer and wait for its `SweepReceipt`
   (recommended ~10s): `submitted`/`confirmed` ends the round; `rejected` or
   silence passes the offer to the next candidate.
3. Stop offering when the authorization is within ~30s of `validBefore`
   (mirroring the relayer's own expiry guard).

This is purely a buyer-side dispatch policy — the wire format is unchanged and
relayers need no upgrade. Receipts remain informational: even after a relayer
accepts, the buyer's source of truth is its on-chain Deposits balance, and the
per-relayer simulation still protects an accepting relayer that raced an
out-of-band submission of the same authorization.

## Privacy note

Broadcasting a sweep reveals the buyer address and amount to connected peers.
The same data becomes public on-chain when the sweep lands; no additional
mitigation is applied in v1.

## Threat notes

A funded buyer can grief relayers by broadcasting valid authorizations and then
front-running with `cancelAuthorization`, causing relayer submissions to revert
after gas is spent. The attacker pays comparable gas to do this, and relayer
exposure is bounded by the per-peer rate limit (default 6/min), the global
in-flight cap (default 2), local signature verification, and simulation before
submission.
