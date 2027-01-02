---
title: Alerts
slug: /gateway/alerts
sidebar_label: Alerts
description: Get a webhook, Telegram message or email when a workspace runs low on credits, a spend limit is near or reached, or spend tracking stops, and automate top-ups from a webhook.
---

# Alerts

Alerts tell you about a problem before your requests start failing: a workspace running low on credits, a spend limit that is nearly used up, or the gateway losing track of spend. Each workspace sets up its own alerts under **Alerts**. The page is open to workspace admins and organization admins.

## What you can be alerted about

| Alert | When | Resolves with |
| --- | --- | --- |
| Credits low (`balance.low`) | The workspace's funds drop below your threshold: its credits plus the USDC still in its wallet, which becomes credits as they free up. The gateway checks every few minutes. | Credits topped up (`balance.ok`) once they are back above it. |
| Out of credits (`balance.empty`) | The buyer refused a request because the wallet has too few credits. This alert works without a threshold. | Credits topped up (`balance.ok`). |
| Spend limit near (`limit.near`) | A key, member or workspace spend limit reaches your warning percent for its period. | The next period, a raised limit or a removed key. No recovery alert is sent. |
| Spend limit reached (`limit.reached`) | A spend limit is used up, so its requests are refused. | The next period, a raised limit or a removed key. No recovery alert is sent. |
| Spend tracking down (`spend_tracking.down`) | For a few minutes the gateway cannot read spend from its buyer, so keys with a spend limit are refused. | Spend tracking recovered (`spend_tracking.ok`). |

A gateway on the same host as a [verifier](/docs/verify) can also send the [verifier's alerts](#verifier-alerts).

Credits alerts say only what a fresh balance shows. While the wallet can't be read, a low-credits alert waits, since the wallet may hold enough. An out-of-credits alert goes out as soon as a request is refused; if the balance can't be read then, it names no amount.

Each alert goes out once when its condition starts. Credits and spend tracking alerts get one recovery when the condition ends; spend limit alerts end quietly. Which verifier alerts get one is in [their table](#verifier-alerts). To get reminders, set **Repeat an open alert**; the alert is then sent again on that schedule until it resolves. Verifier alerts have their own **Repeat an open verifier alert**.

## Thresholds

- **Low credits below (USD)**: the funds that trigger a low-credits alert, counting the credits and the USDC still in the workspace wallet. Credits are capped at the wallet's credit limit, so a larger top-up waits in the wallet and is swept in as credits are spent; the alert counts it. Leave it empty to turn the alert off.
- **Top up to (USD)**: the funds (credits plus wallet) you want after a top-up. Alerts include what to send as `suggested_topup_usd`: the shortfall plus the buyer's deposit fee, and enough (with any USDC already in the wallet) to reach the smallest deposit the buyer accepts, so it can be less than that minimum. It is rounded up to a cent, unless the extra cent could stop the sweep at the credit limit. A value that can't be read is `null`, never a guess, and so is an amount that depends on it. If you run the buyer yourself (`--no-buyer`), update it along with the gateway: until then alerts name no amount, so a top-up script gets none. An alert that opens without an amount or without a deposit address is followed by one more, with its own `id`, at the first check that has both, unless the shortage ends first. Without a threshold and a target there is no amount and no follow-up.
- **Warn at % of a spend limit**: for example `80`. Leave it empty to get alerts only when a limit is reached.

## Destinations

Add as many destinations as you need, up to 20 per workspace. For each one, choose which alerts it gets: **Credits**, **Spend limits**, **Spend tracking** and, for organization admins in the Default workspace with a verifier on the gateway's host, **Verifier**. Use **Send a test alert** in a destination's menu to check that it works. **Recent deliveries** lists every alert sent, including retries. While the gateway keeps running, a failed delivery is retried three times over about 12 minutes. Retries of **Credits** alerts continue after a gateway restart, when a retry can come at the next check. One that asks for money waits until a fresh balance still shows the shortage, and carries the amount of that moment. A retry is dropped once its condition ends, once a newer alert or recovery for it is sent, or once the destination no longer takes that alert.

### Webhook

The gateway sends each alert as a JSON `POST`:

```json
{
  "id": "evt_…",
  "type": "balance.low",
  "severity": "warning",
  "created_at": "2026-11-26T09:00:00.000Z",
  "workspace": { "id": "ws_default", "name": "Default" },
  "title": "Default: credits are low",
  "message": "$3.20 left, below the alert threshold of $10.00. …",
  "data": {
    "wallet_address": "0x…",
    "funds_usd": "3.200000",
    "available_usd": "3.200000",
    "wallet_usd": "0.000000",
    "threshold_usd": "10.000000",
    "topup_target_usd": "50.000000",
    "suggested_topup_usd": "46.850000",
    "console_url": "https://gateway.example.com/console/wallet"
  }
}
```

The headers say which alert was sent (`x-antseed-event`) and identify the delivery (`x-antseed-delivery`, the same as `id`; a retry keeps it, including after a restart, so you can skip duplicates). Any 2xx answer counts as delivered. Redirects are not followed.

Every delivery is signed. When you add a webhook, the console shows its signing secret once. Use **New signing secret** to replace it. The `x-antseed-signature` header has the form `t=<unix seconds>,v1=<hex>`, where `v1` is the HMAC-SHA256 of `<t>.<raw body>` keyed with the secret. Check the signature, and that `t` is recent, before you act on an alert:

```js
const [t, v1] = header.split(',').map((part) => part.split('=')[1])
const expected = crypto.createHmac('sha256', SIGNING_SECRET).update(`${t}.${rawBody}`).digest('hex')
const valid = crypto.timingSafeEqual(Buffer.from(v1, 'hex'), Buffer.from(expected, 'hex'))
  && Math.abs(Date.now() / 1000 - Number(t)) < 300
```

**Automatic top-ups.** Point a webhook at a script you run. On `balance.low` or `balance.empty`, the script sends `suggested_topup_usd` in USDC on Base to `wallet_address` from your treasury wallet or an exchange account. With automatic sweeping on (the default), USDC that reaches the workspace wallet becomes credits on its own (see [Funding](/docs/gateway/funding)). The gateway never moves funds itself. The script decides what to send, so cap what it can spend.

The amount, the balances and the address can be `null`. A script written before that needs these rules:

- `null` means unknown, never `0`.
- Send money only when `suggested_topup_usd` is above `0` and `wallet_address` is set. Otherwise answer 2xx and wait for the follow-up.
- Remember the `id`s you have paid and skip them. A retry keeps its `id`, even when its amount has changed.
- Subtract your own transfers that have not arrived yet: no balance shows them.

The webhook URL is never shown in full after it is saved, because URLs often carry a token. Webhooks may point at a private or loopback address, such as a script on the same host. Link-local and cloud metadata addresses are refused.

### Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Add the bot to the chat, group or channel that should get alerts.
3. Add a Telegram destination with the token and the chat id (a number such as `-1001234567890`, or a public `@channel` name).

The token stays on the gateway. The console shows only its last characters.

### Email

Email goes through an SMTP server you configure on the gateway host. Set both variables in the gateway's environment and restart it:

| Variable | Example |
| --- | --- |
| `ANTSEED_GATEWAY_SMTP_URL` | `smtps://user:password@smtp.example.com:465` |
| `ANTSEED_GATEWAY_SMTP_FROM` | `Antseed Gateway <alerts@example.com>` |

Any SMTP provider works. Until both variables are set, the console cannot add email destinations. Each email destination takes up to 10 addresses.

## Verifier alerts

When a verifier is configured on the gateway's host (through `verifier` settings in `config.json` or `ANTSEED_VERIFIER_DATA_DIR`), or `antseed verifier watch` runs or ran there, organization admins in the Default workspace see how the verifier is doing on **Alerts** and can subscribe destinations there to **Verifier**. Before `watch` starts for the first time, the page shows that the verifier is not started yet without firing a stopped alert, so you can configure destinations ahead of time. The gateway reads verifier status from a small file the verifier writes (`verifier/evidence/health.json` in its data directory). It makes no chain requests for it.

To tell whether `watch` is still running, the gateway checks the verifier's process ID, so it must be able to see that process. In Docker, a shared data folder alone is not enough: run both in the same container, or let their containers share a PID namespace (`--pid`); otherwise the gateway can report the wrong status.

Run the verifier with the same CLI version as the gateway, or a newer one. A `watch` from before verifier alerts writes no status file, so the page shows it as running but not monitored, and the gateway can't alert when it stops.

| Alert | When | Resolves with |
| --- | --- | --- |
| Verifier stopped (`verifier.stopped`) | Continuous `antseed verifier watch` is gone, or it has made no progress for a long time. One-shot `watch --once` runs are not monitored for missed or stalled ticks; monitor those through your cron or systemd timer. | `verifier.running` |
| Deposit too low (`verifier.deposit_shortfall`) | A run stopped, or the buyer refused an audit, for lack of USDC deposits. | `verifier.deposit_ok` |
| ETH low (`verifier.gas_low`), out of ETH (`verifier.gas_out`) | The auditor wallet has less than 0.001 ETH on Base, or a submit could not pay for gas. Every submit reads the balance once when it ends, also one with nothing to send yet, but not while a transaction may still be pending. | `verifier.gas_ok` |
| Run failed (`verifier.run_failed`) | A run or some of its models failed, or the Base RPC did not answer two runs in a row. One seller's own failure does not count. | Ends quietly, with a run that audits without a problem while no failed audit waits for its retry, or with the first run of a later epoch that has no problem. |
| Submit failed (`verifier.submit_failed`) | A submit failed, a transaction stayed pending for two submits, the Base RPC did not answer two submits in a row, or an epoch ended with results that were not submitted. | Ends quietly, with a submit that goes through or finds the results on-chain. Results lost at the end of an epoch are alerted once, without reminders. |
| Deadline close (`verifier.deadline_risk`) | The epoch ends within 2 hours and results are not submitted, or a confirmation this auditor owes is due within 3 hours. Results and confirmations are alerted separately, each once per epoch while the warning stays open. | Ends quietly, when nothing is due any more or the deadline has passed. |

An alert names the kind of problem and the models it concerns. The error itself stays on the verifier's host: see the output of `verifier watch`, or run `antseed verifier logs` there.

The gateway looks in its own data directory (`verifier/evidence/health.json`), or in `verifier.evidenceDir` when the gateway's config sets it. For a verifier with another data directory that uses the default `verifier/evidence` subdirectory, set `ANTSEED_VERIFIER_DATA_DIR` to that data directory in the gateway's environment and restart the gateway. If the verifier writes to a custom `verifier.evidenceDir`, set `verifier.evidenceDir` in the gateway's config instead, leave `ANTSEED_VERIFIER_DATA_DIR` unset (the environment variable always looks under `<dir>/verifier/evidence`), and restart the gateway.

Enable **Credits** (with a **Low credits below** threshold) alongside **Verifier** to get warned before buyer USDC runs too low for new payment channels. **Credits** watches the selected workspace's buyer wallet, so it gives advance warnings for the verifier's buyer only when the gateway workspace monitors the same wallet the verifier uses. If the verifier uses a different buyer wallet, `ANTSEED_VERIFIER_DATA_DIR` only reads verifier status; **Verifier** still sends `verifier.deposit_shortfall` when an audit stops or the buyer refuses a request, rather than warning on a low balance in advance.

Stopping `verifier watch` on purpose also raises `verifier.stopped`. When you stop running a verifier on this host for good, delete its `health.json` and remove `ANTSEED_VERIFIER_DATA_DIR` or the `verifier` settings from the gateway's config. Then restart the gateway, and it no longer shows the verifier.

## Who can see and change alerts

Workspace admins and organization admins can open **Alerts**, change thresholds, and add, edit, test or remove ordinary destinations. Host verifier status, verifier delivery logs and **Repeat an open verifier alert** are visible only to organization admins in the Default workspace. Default workspace admins who are not organization admins can see destinations subscribed to **Verifier** in read-only form, but cannot change, test, rotate secrets on, or remove them, nor subscribe destinations to **Verifier**. Every change is recorded in the audit log. Alerts link to the console only when the gateway has a public URL (`--public-url`, or a tunnel).
