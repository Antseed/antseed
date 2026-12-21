---
title: Run a gateway with Docker
slug: /gateway/docker
description: Run the Antseed gateway and its buyer in one container, with Docker Compose and Caddy for HTTPS.
sidebar_label: Run with Docker
---

# Run a gateway with Docker

The gateway image runs the [gateway](/docs/gateway) and the buyer it uses in one container. It is published as `ghcr.io/antseed/gateway`, tagged with the version of the Antseed CLI inside (`ghcr.io/antseed/gateway:<version>`) and `latest`, for linux/amd64 and linux/arm64.

Prefer the [server installer](/docs/gateway/server) on a plain Linux server: it also sets up HTTPS and updates from the console. Use the image when your servers already run containers.

## With HTTPS (Docker Compose)

You need a machine with Docker Compose, a DNS record for your domain pointing at it, and ports 80 and 443 open. Get [`compose.yaml`](https://github.com/Antseed/antseed/blob/main/deploy/gateway/compose.yaml) and its [`Caddyfile`](https://github.com/Antseed/antseed/blob/main/deploy/gateway/Caddyfile) into one directory, then start it:

```bash
curl -fsSLO https://raw.githubusercontent.com/Antseed/antseed/main/deploy/gateway/compose.yaml
curl -fsSLO https://raw.githubusercontent.com/Antseed/antseed/main/deploy/gateway/Caddyfile
ANTSEED_GATEWAY_DOMAIN=gateway.example.com docker compose up -d
```

[Caddy](https://caddyserver.com) gets and renews the certificate. It shares the gateway container's network, so the gateway listens only inside the container, and the client addresses Caddy forwards are trusted, as with the server installer. Put the variables in an `.env` file beside `compose.yaml` to keep them across restarts.

Then claim the console. Print the one-time setup link and open it:

```bash
docker compose exec gateway antseed gateway console-link
```

Create an API key there, or on the command line:

```bash
docker compose exec gateway antseed gateway key create --label alice
```

Clients use `https://gateway.example.com/v1` as their base URL. Fund the wallet from the console (**Wallet & Funding**); see [Funding](/docs/gateway/funding).

## Without a proxy

To try it on one machine, publish the gateway's port and tell it the address you open the console at:

```bash
docker run -d --name antseed-gateway --restart unless-stopped \
  -v antseed:/var/lib/antseed \
  -p 127.0.0.1:8379:8379 \
  -e ANTSEED_GATEWAY_PUBLIC_URL=http://localhost:8379 \
  ghcr.io/antseed/gateway:latest
docker exec antseed-gateway antseed gateway console-link
```

`ANTSEED_GATEWAY_PUBLIC_URL` is required here: the gateway sees requests through a published port as coming from another address, so without it the console can't tell its own origin and offers no passkey sign-in. Bound to `127.0.0.1`, only this machine can reach the gateway. Publishing it on other addresses serves plain HTTP, so API keys cross the network unencrypted; put an HTTPS proxy in front instead.

## Data

Everything the gateway keeps (wallet keys, API keys, members, usage and the buyer's state) is in the volume at `/var/lib/antseed`. Back it up, and never run two containers on the same volume. To move an existing gateway into a container, [export it](/docs/gateway/migrate) and import the bundle into the volume before the first start:

```bash
docker run --rm -it -v antseed:/var/lib/antseed -v "$PWD/antseed-gateway.bundle:/tmp/gateway.bundle:ro" \
  ghcr.io/antseed/gateway:latest gateway import /tmp/gateway.bundle --public-url https://gateway.example.com
```

### Encrypt wallet keys at rest

Pass a passphrase of at least 12 characters in a file, and the buyer encrypts the wallet keys it creates. With Compose, add to the `gateway` service:

```yaml
    environment:
      ANTSEED_PASSPHRASE_FILE: /run/secrets/antseed_passphrase
    secrets:
      - antseed_passphrase
```

and at the top level:

```yaml
secrets:
  antseed_passphrase:
    file: ./antseed-passphrase.txt
```

Losing the passphrase makes the wallets unrecoverable. To encrypt keys that already exist, see [Protecting wallet keys](/docs/gateway/wallet-keys).

## Upgrade

The image doesn't update itself, and the console's update button is not available in it. To upgrade, pull the new image and recreate the container; the volume keeps all data:

```bash
docker compose pull && docker compose up -d
```

Pin a version with `ANTSEED_VERSION=<version>` (Compose) or the image tag instead of `latest` to upgrade only when you choose.

## Options

The container runs `antseed gateway start --host 0.0.0.0`. Arguments after the image name replace that command, so every [`gateway start` flag](/docs/commands) works, for example x402 top-ups with `gateway start --host 0.0.0.0 --x402-facilitator cdp`. Console sign-in through single sign-on uses the same environment variables as the [server installer](/docs/gateway/server#console-sign-in-options).

Logs go to the container's output: `docker compose logs -f gateway`. Lines from the buyer start with `[buyer]`.

Next: [Sign-in and access](/docs/gateway/sign-in).
