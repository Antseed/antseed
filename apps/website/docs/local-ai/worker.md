---
title: Serve a pool from a sealed DGX Spark
slug: /local-ai/worker
sidebar_label: Sealed DGX Spark
description: Join a colony pool with antseed-pool-worker in front of a sealed inference service on a DGX Spark, which proves through its TPM that it is locked.
---

# Serve a pool from a sealed DGX Spark

`antseed-pool-worker` joins a [colony pool](/docs/local-ai) in front of a sealed inference service, [spark-seal](https://github.com/Antseed/spark-seal) on a DGX Spark. The service holds the only decryption key and proves through its TPM that the machine is locked. The worker passes requests, answers and that proof on, and can read none of the prompts.

It is experimental. The service signs what each answer used, so the worker is paid for paid requests without reading them. A pool also admits [Macs](/docs/local-ai/mac).

## Before a pool will take it

The pool's operator, and every buyer, check the proof against reference values of their own: what a good boot of the sealed image records, and which TPM chips are in DGX Sparks. Antseed publishes some in the `@antseed/sealed-boots` package, for the chips they name. Unless one covers your machines, the pool refuses the worker and the buyer sends it nothing until the operator and the buyer each configure a reference.

## Run it

Set up the sealed service as its repository describes. Run the worker on another machine and reach the service through an SSH tunnel:

```bash
npm install -g @antseed/provider-colony-pool

ssh -N -L 8898:127.0.0.1:8898 user@head &
antseed-pool-worker \
  --pool wss://pool.example.com:8790 \
  --sealed-service 127.0.0.1:8898 \
  --services deepseek-v4.1-flash
```

On first run the worker creates its key in `~/.antseed-worker/key`. That key's address is your worker address. The encryption key is not this one: the sealed service makes it new each boot, and the machine records it in its TPM.

## Getting paid

The worker serves a channel only while the buyer's signed payment covers its earlier answers there, at most one answer behind. It counts an answer from the usage receipt the sealed service signs for it, which the buyer checks before paying. The pool contract credits your share to the worker's address until you link a wallet with `--link-payout`.

## Options

| Option | What it does |
|---|---|
| `--pool <url>` | The pool's WebSocket address |
| `--sealed-service <host:port>` | The sealed service. It must be on the worker's machine (`localhost`, `127.0.0.1` or `[::1]`), so reach another with `ssh -L` |
| `--services <list>` | Services to serve, by name: the sealed service picks its own model |
| `--models <list>` | The model each service runs, as `service=repo@revision`. A pool that pins a model routes a service only to workers that report it |
| `--concurrency <n>` | Requests to run at once (default 1) |
| `--compute-windows <spec>` | Serve only within local-time windows, such as `mon-fri 09:00-18:00` |
| `--key-file <path>` | Worker key (default `~/.antseed-worker/key`). Each channel's account is kept next to it as `<path>.payments.json` |
| `--rpc-url <url>` | RPC the worker checks each request's channel on (default: the chain's public RPC). Requests whose channel can't be checked are refused |
| `--chain-id <id>` | `base-mainnet` (default), `base-sepolia` or `base-local` |
| `--channels-address <address>` | Channels contract to read instead of the chain's default |
| `--no-serve-free` | Refuse free requests |
| `--free-per-hour <n>` | Most free requests to serve an hour (default: no cap) |
| `--stats` | Print this worker's earnings, as the pool estimated them, and exit |
| `--link-payout <wallet>` | Sign a link of this worker's earnings to your wallet and print its code (needs `--pool-contract`; sends nothing) |
| `--pool-contract <address>` | The pool's contract address, from its operator |

The full protocol is in [Sealed DGX Spark workers](https://github.com/Antseed/antseed/blob/main/docs/protocol/colony-pool.md#sealed-dgx-spark-workers).
