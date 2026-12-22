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

You need a machine with Docker Compose, a DNS record for your domain pointing at it, and ports 80 and 443 open. Get [`compose.yaml`](https://github.com/Antseed/antseed/blob/main/deploy/gateway/compose.yaml) and its [`Caddyfile`](https://github.com/Antseed/antseed/blob/main/deploy/gateway/Caddyfile) into one directory, and put your domain in an `.env` file beside them. Every `docker compose` command in that directory reads it:

```bash
curl -fsSLO https://raw.githubusercontent.com/Antseed/antseed/main/deploy/gateway/compose.yaml
curl -fsSLO https://raw.githubusercontent.com/Antseed/antseed/main/deploy/gateway/Caddyfile
echo 'ANTSEED_GATEWAY_DOMAIN=gateway.example.com' > .env
```

Moving an existing gateway? [Import it](#import-an-existing-gateway) now, before the first start. Then start it:

```bash
docker compose up -d
```

[Caddy](https://caddyserver.com) gets and renews the certificate. It shares the gateway container's network, so the gateway listens only inside the container, and the client addresses Caddy forwards are trusted, as with the server installer.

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

Everything the gateway keeps (wallet keys, API keys, members, usage and the buyer's state) is in the volume at `/var/lib/antseed`. Back it up, and never run two containers on the same volume. Compose names the volume after its project (`<directory>_antseed`); the `docker run` example above uses one called `antseed`.

The gateway runs as UID and GID `10001`. A file you mount for it to read, such as a migration bundle or a passphrase file, must be readable by that user. Give it a private copy owned by `10001`, never a world-readable one. With rootless Docker or user namespace remapping, use the host UID that `10001` maps to instead.

### Import an existing gateway

[Export the gateway](/docs/gateway/migrate) on the old machine, copy the bundle over, and import it into the volume before the gateway's first start. First give the gateway's user a private copy of the bundle:

```bash
sudo install -o 10001 -g 10001 -m 0400 antseed-gateway.bundle import.bundle
```

With Compose, import with `docker compose run`, which uses the same volume as `docker compose up`:

```bash
docker compose run --rm -v "$PWD/import.bundle:/run/import.bundle:ro" gateway \
  gateway import /run/import.bundle --public-url https://gateway.example.com
```

Without Compose, mount the volume the container will run with:

```bash
docker run --rm -it -v antseed:/var/lib/antseed -v "$PWD/import.bundle:/run/import.bundle:ro" \
  ghcr.io/antseed/gateway:latest gateway import /run/import.bundle --public-url http://localhost:8379
```

The import asks for the bundle password. Afterwards, delete the copy (`sudo rm import.bundle`) and the bundle on both machines.

### Encrypt wallet keys at rest

Pass a passphrase of at least 12 characters in a file, and the buyer encrypts the wallet keys it creates. Write it on the first line of a file only the gateway's user can read:

```bash
sudo install -o 10001 -g 10001 -m 0400 /dev/null antseed-passphrase.txt
sudo tee antseed-passphrase.txt >/dev/null   # type the passphrase, Enter, then Ctrl-D
```

With Compose, add to the `gateway` service:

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

To upgrade only when you choose, pin a version: `ANTSEED_VERSION=<version>` in `.env` (Compose), or the image tag instead of `latest`. The Compose file pins its Caddy image, so `docker compose pull` changes Caddy only after you download a newer `compose.yaml`.

## Options

The container runs `antseed gateway start --host 0.0.0.0`. Arguments after the image name replace that command, so every [`gateway start` flag](/docs/commands) works, for example x402 top-ups with `gateway start --host 0.0.0.0 --x402-facilitator cdp`. Console sign-in through single sign-on uses the same environment variables as the [server installer](/docs/gateway/server#console-sign-in-options); add them to the `gateway` service's `environment`.

Logs go to the container's output: `docker compose logs -f gateway`. Lines from the buyer start with `[buyer]`.

Next: [Sign-in and access](/docs/gateway/sign-in).
