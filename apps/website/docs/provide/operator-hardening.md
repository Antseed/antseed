---
id: operator-hardening
title: Operator hardening
slug: /provide/operator-hardening
sidebar_label: Operator hardening
description: Host and network isolation steps for operators running a local Antseed seller and inference engine.
---

# Operator hardening

This guide covers host and network defense-in-depth for operators running an Antseed seller with the `local-llm` plugin and a local OpenAI-compatible inference engine (such as Ollama, llama.cpp, `mlx_lm.server`, or vLLM).

**Privacy boundary:** these steps isolate your home network, host files, and inference engine from one another, but they are **not** a hardware TEE. Host RAM is not encrypted, a kernel exploit or privileged host user can read process memory, and OS swap can write active memory to disk unless swap is disabled. See [Privacy and verification](/docs/local-ai/privacy/) for the exact threat model and limits, or [Run a TEE-attested seller](/docs/provide/tee/) when buyers require hardware-encrypted execution.

## Pre-share checklist

Complete these four checks before serving traffic from a home machine.

### Hide your home IP

Route outbound traffic through a user-owned WireGuard VPN, or put a small stateless VPS in front of your seller with `antseed seller forward`.

- **Outbound-only setups (colony pool workers and outbound lookups):** Mullvad or another WireGuard provider hides your residential IP for outbound connections such as [colony pool workers](/docs/local-ai/worker/) and Base RPC requests. Mullvad discontinued inbound port forwarding in 2023, so it does not accept direct inbound P2P buyer connections.
- **Direct inbound P2P sellers:** either use a WireGuard provider that supports inbound port forwarding (for example AirVPN or ProtonVPN) or front your seller with `antseed seller forward` on a small stateless VPS that holds no wallet keys, prompts, or model weights.

Using `antseed seller forward` requires four things together:

1. **A Layer-4 TCP TLS terminator in front of the home seller.** `antseed seller forward` tunnels raw P2P signaling TCP over verified TLS (default port `443`), so place a Layer-4 TCP TLS terminator such as nginx with `ngx_stream_ssl_module`, HAProxy, or `stunnel` in front of your seller's TCP signaling port (`6882`). Standard HTTP-only reverse proxies cannot carry raw signaling TCP.
2. **`seller.publicAddress` pointing at the VPS.** Set it to `<vps-host>:6882` so buyers dial the forwarder.
3. **A higher per-IP connection limit.** Raise `seller.maxInboundConnectionsPerIp` above its default of `64` directly in `config.json` (see [Node settings](/docs/provide/config/#node-settings)), because every buyer connection reaches your seller from the forwarder's address.
4. **Outbound DHT UDP blocked or tunnelled on the home host.** `antseed seller start` still announces its own listening endpoint on the public DHT even when `seller.publicAddress` is set. Block outbound UDP from source port `6881` (or all direct internet UDP) from the home host, or route the seller through a VPN, so the home seller does not advertise your residential IP.

```bash
# On the home seller, point buyers at the VPS:
antseed config seller set publicAddress "<vps-host>:6882"

# Also add "maxInboundConnectionsPerIp": 1024 under "seller" in config.json.

# On the stateless VPS with a public IP, forward TCP 6882 to your Layer-4 TLS endpoint:
antseed seller forward \
  --to <your-tls-endpoint>:443 \
  --peer <40-hex-peer-id> \
  --port 6882 \
  --dht-port 6881
```

### Isolate the network segment

Place the host on a dedicated VLAN or router guest subnet and drop RFC1918 traffic from that subnet to your main LAN. Allow only outbound WireGuard UDP or your forwarder tunnel, plus HTTPS egress over the tunnel for Base RPC.

### Separate the host account

Run the seller and inference engine inside a dedicated non-admin macOS account or an unprivileged Proxmox LXC that holds no personal files, browser profiles, or unrelated credentials.

### Isolate the inference engine

Keep the local inference server unreachable from the internet and your LAN:

- On a single host, bind the inference server to `127.0.0.1:8080` rather than `0.0.0.0`.
- In Docker, attach the inference engine only to an `internal: true` bridge network (`engine_net`) that has no default gateway.
- Mount model weights read-only, set `HF_HUB_OFFLINE=1` so the engine does not download files at runtime, disable core dumps (`ulimit -c 0`), and run the seller with `ANTSEED_CONTENT_FREE_LOGS=1` and `--no-dashboard`.

## macOS setup

Create a non-admin `antseed` account with its own data, config, and model directories under `/Users/antseed`, disable core dumps, and keep the local inference server bound to loopback (`127.0.0.1:8080`).

```bash
# 1. Create a dedicated standard (non-admin) macOS account
sudo sysadminctl -addUser antseed -fullName "Antseed Seller" -home /Users/antseed -password -

# 2. Create private state and read-only weights directories under /Users/antseed,
#    install the local-llm provider plugin into /Users/antseed/.antseed/plugins, and add a service
sudo -u antseed mkdir -m 0700 -p /Users/antseed/data
sudo -u antseed mkdir -m 0755 -p /Users/antseed/models
sudo -iu antseed antseed \
  --data-dir /Users/antseed/data \
  --config /Users/antseed/config.json \
  config seller add-provider local --plugin local-llm --base-url http://127.0.0.1:8080
sudo -iu antseed antseed \
  --data-dir /Users/antseed/data \
  --config /Users/antseed/config.json \
  config seller add-service local <model-id> --input <input-usd> --output <output-usd>
# If you maintain your own seller-config.json, copy it into place after installing the plugin:
# sudo install -o antseed -g staff -m 0600 /path/to/seller-config.json /Users/antseed/config.json

# 3. Start your OpenAI-compatible local inference engine on loopback only
sudo -iu antseed bash -c '
  ulimit -c 0
  export HF_HUB_OFFLINE=1
  # Replace with your local engine command (for example llama-server or mlx_lm.server):
  llama-server \
    --host 127.0.0.1 \
    --port 8080 \
    --model /Users/antseed/models/<model-file>.gguf
'

# 4. Connect WireGuard or Mullvad, then start the seller under the same account
sudo -iu antseed bash -c '
  ulimit -c 0
  export ANTSEED_CONTENT_FREE_LOGS=1
  export ANTSEED_SKIP_PLUGIN_UPDATE_CHECK=1
  export ANTSEED_NO_UPDATE_CHECK=1
  export ANTSEED_TELEMETRY=0
  export DO_NOT_TRACK=1
  antseed \
    --data-dir /Users/antseed/data \
    --config /Users/antseed/config.json \
    seller start --no-dashboard
'
```

Run the seller and engine in a dedicated login session or `launchd` user agent owned by `antseed` so files in your personal account stay unreadable to the seller UID. Running `config seller add-provider` as `antseed` before setting `ANTSEED_SKIP_PLUGIN_UPDATE_CHECK=1` installs `@antseed/provider-local-llm` into `/Users/antseed/.antseed/plugins`, since `ANTSEED_SKIP_PLUGIN_UPDATE_CHECK=1` disables runtime installs as well as update checks. Keep FileVault enabled on macOS: Apple Silicon encrypts swap, but macOS with System Integrity Protection enabled does not disable swap completely.

## Proxmox LXC setup

Create an unprivileged Linux container on an isolated VLAN with swap disabled (`--swap 0`) and mount model weights read-only from the host.

```bash
# 1. Create an unprivileged container on VLAN <vlan-id> with zero swap
pct create 210 local:vztmpl/<debian-template>.tar.zst \
  --hostname antseed-seller \
  --unprivileged 1 \
  --cores 4 \
  --memory 8192 \
  --swap 0 \
  --rootfs local-lvm:16 \
  --net0 name=eth0,bridge=vmbr0,tag=<vlan-id>,firewall=1,ip=dhcp \
  --features nesting=1

# 2. Mount model weights read-only into the container
pct set 210 -mp0 /srv/models/weights,mp=/weights,ro=1
pct start 210

# 3. Create a dedicated user, persistent state directory, and core-dump limit
pct exec 210 -- useradd --system --create-home --shell /usr/sbin/nologin antseed
pct exec 210 -- install -d -o antseed -g antseed -m 0700 /var/lib/antseed
pct exec 210 -- bash -c 'echo "* hard core 0" > /etc/security/limits.d/antseed-nocore.conf'
```

Enable the Proxmox container firewall on `eth0` with default-drop inbound rules and outbound rules limited to your WireGuard endpoint or forwarder. Bind your local inference server inside the container to `127.0.0.1:8080`, pass `--data-dir /var/lib/antseed --config /etc/antseed/config.json`, and start the seller with `ANTSEED_CONTENT_FREE_LOGS=1` and `--no-dashboard`.

## Docker setup with WireGuard

Use the compose template at [`deploy/operator-hardening/docker-compose.vpn.yml`](https://github.com/Antseed/antseed/blob/main/deploy/operator-hardening/docker-compose.vpn.yml):

- **`vpn`** runs digest-pinned Gluetun (`qmcgaw/gluetun:v3.40.0`) with `FIREWALL_ENABLED_DISABLING_IT_SHOOTS_YOU_IN_YOUR_FOOT=on`, `DOT=on`, `PUID=0`/`PGID=0`, `PUBLICIP_FILE=/tmp/ip`, `cap_add: [NET_ADMIN, NET_BIND_SERVICE]`, `/tmp` and `/run` tmpfs mounts (for `servers.json`, `wireguard-go`, and `iptables-legacy`), and `/gluetun-entrypoint healthcheck` so the read-only container can start WireGuard and bind its local DoT listener on port `53` without writing `/etc/passwd`. It attaches to `default` (for the WireGuard tunnel) and `engine_net` (`internal: true`, `172.30.0.0/24`), so Gluetun's local-network firewall rules allow direct traffic to `engine_net` while blocking non-VPN internet egress, and maps `engine` to `172.30.0.10` in `extra_hosts` so name resolution works while Gluetun's DoT server owns `/etc/resolv.conf`.
- **`seller`** shares `vpn`'s network namespace (`network_mode: "service:vpn"`), waits for `vpn` to pass its healthcheck (`condition: service_healthy`), starts `seller start --no-dashboard` with `ANTSEED_CONTENT_FREE_LOGS=1` and `ANTSEED_SKIP_PLUGIN_UPDATE_CHECK=1`, and reaches the engine at `LOCAL_LLM_BASE_URL=http://engine:8080`. Omit `baseUrl` on your `local-llm` provider in `config.json` (or set it to `http://engine:8080`), because `config.json`'s `baseUrl` overrides `LOCAL_LLM_BASE_URL`. Keep `HOME=/home/antseed` separate from `ANTSEED_DATA_DIR=/var/lib/antseed` and bake `@antseed/provider-local-llm` into `/home/antseed/.antseed/plugins` (owned by `10001:10001`, matching `deploy/tee-seller/Dockerfile`) so startup needs no runtime npm installs and image upgrades are never shadowed by stale plugins on the persistent data volume.
- **`engine`** runs your OpenAI-compatible local inference image attached **only** to `engine_net` (`internal: true`), so it has no default gateway and zero internet egress. It runs read-only with `HF_HUB_OFFLINE=1`, read-only `/weights`, `cap_drop: [ALL]`, `no-new-privileges:true`, `ulimits.core: 0`, and `logging.driver: none`, and avoids overriding `entrypoint` so distroless images work unchanged.

:::warning Keep `ANTSEED_DATA_DIR` on a persistent volume
The template mounts the named volume `antseed_data` at `/var/lib/antseed` for `ANTSEED_DATA_DIR`, while keeping `HOME` at `/home/antseed` inside the immutable image. Never replace `antseed_data` with `tmpfs`: a container restart would delete `identity.key` and unsettled payment channels in `payments/sessions.db`. To keep `identity.key` encrypted at rest, see [Protecting wallet keys](/docs/gateway/wallet-keys/).
:::

Both `seller` and `engine` run as UID/GID `10001:10001`. Set ownership and permissions before starting the stack:

```bash
# 1. Install your WireGuard config and seller config atomically with 0600 permissions
#    (vpn runs as UID 0 with cap_drop: [ALL], so wg0.conf must be owned by 0:0 on rootful Docker;
#    on rootless Docker, use `install -m 0600` without `-o 0 -g 0` so container UID 0 maps to your host user)
sudo install -o 0 -g 0 -m 0600 /path/to/wg0.conf deploy/operator-hardening/wg0.conf
sudo install -o 10001 -g 10001 -m 0600 /path/to/seller-config.json deploy/operator-hardening/config.json

# Make sure UID 10001 can read host model weights (and owns /home/antseed/.antseed/plugins and /var/lib/antseed in your seller image)
chmod -R a+rX /srv/models/weights

# 2. Pin each image by its 64-hex digest and set WEIGHTS_DIR in .env
cat <<'EOF' > deploy/operator-hardening/.env
ANTSEED_SELLER_IMAGE=<registry>/<your-antseed-seller-image>
ANTSEED_SELLER_IMAGE_SHA256=<64-hex-seller-digest>
LOCAL_LLM_IMAGE=<registry>/<your-local-llm-image>
LOCAL_LLM_IMAGE_SHA256=<64-hex-engine-digest>
WEIGHTS_DIR=/srv/models/weights
EOF

# 3. Start the isolated stack
docker compose -f deploy/operator-hardening/docker-compose.vpn.yml up -d
```

If you run a direct inbound P2P seller over a WireGuard provider that supports inbound port forwarding, uncomment `FIREWALL_VPN_INPUT_PORTS` on `vpn` and list your forwarded DHT and signaling ports. Leave it commented out for outbound colony pool workers or sellers behind `antseed seller forward`.

Verify from the host that `engine` is attached only to `engine_net`, that `engine_net` is marked `internal=true`, and that `engine`'s root filesystem is read-only (works on distroless images without a shell):

```bash
ENGINE_ID=$(docker compose -f deploy/operator-hardening/docker-compose.vpn.yml ps -q engine)
docker inspect -f 'networks={{range $k, $_ := .NetworkSettings.Networks}}{{$k}} {{end}}readonly={{.HostConfig.ReadonlyRootfs}}' "$ENGINE_ID"
NET_NAME=$(docker inspect -f '{{range $k, $_ := .NetworkSettings.Networks}}{{$k}}{{end}}' "$ENGINE_ID")
docker network inspect -f 'internal={{.Internal}}' "$NET_NAME"
```

The first command prints only the Compose project's `engine_net` network name with `readonly=true`, and the second prints `internal=true`.

## See also

- [Privacy and verification](/docs/local-ai/privacy/): threat model and limits for local AI workers.
- [Run a TEE-attested seller](/docs/provide/tee/): hardware-encrypted Intel TDX seller deployment.
- [Seller configuration](/docs/provide/config/): `publicAddress`, `maxInboundConnectionsPerIp`, and `local-llm` settings.
- [Protecting wallet keys](/docs/gateway/wallet-keys/): encrypting `identity.key` with `ANTSEED_PASSPHRASE` or `ANTSEED_PASSPHRASE_FILE`.
- [Flags and environment variables](/docs/flags/): `ANTSEED_CONFIG`, `ANTSEED_DATA_DIR`, and `ANTSEED_SKIP_PLUGIN_UPDATE_CHECK`.
