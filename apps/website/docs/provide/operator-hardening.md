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

1. **A reachable Layer-4 TCP TLS terminator in front of the home seller.** `antseed seller forward` initiates a new verified TLS connection from the VPS to `--to` (default port `443`) for every buyer connection; the seller does not open a reverse tunnel to the VPS. Place a Layer-4 TCP TLS terminator such as nginx with `ngx_stream_ssl_module`, HAProxy, or `stunnel` in front of your seller's TCP signaling port (`6882`), present a certificate matching the `--to` hostname trusted by the VPS (via a public CA or `NODE_EXTRA_CA_CERTS`), and route the VPS to that terminator over a private link (such as a dedicated WireGuard tunnel between the VPS and the home terminator) instead of exposing your residential IP directly. Standard HTTP-only reverse proxies cannot carry raw signaling TCP.
2. **`seller.publicAddress` pointing at the VPS.** Set it to `<vps-host>:6882` so buyers dial the forwarder.
3. **Higher per-IP connection limits and UPnP disabled.** Raise `seller.maxInboundConnectionsPerIp` above its default of `64` directly in `config.json` (see [Node settings](/docs/provide/config/#node-settings)), because every buyer connection reaches your seller from the forwarder's address. If the TLS terminator does not connect to the seller over `127.0.0.1`, also raise or set `"metadataRequestsPerIpPerMinute": 0` under `"seller"` (default `60` per minute). Set `"natTraversal": false` under `"network"` so the seller does not attempt UPnP or NAT-PMP port mapping on your home router.
4. **Outbound DHT UDP blocked or tunnelled on the home host.** `antseed seller start` still announces its own listening endpoint on the public DHT even when `seller.publicAddress` is set. Block outbound UDP from source port `6881` (or all direct internet UDP) from the home host, or route the seller through a VPN, so the home seller does not advertise your residential IP.

```bash
# On the home seller, point buyers at the VPS:
antseed config seller set publicAddress "<vps-host>:6882"

# Also set in config.json:
#   "seller": { "maxInboundConnectionsPerIp": 1024, "metadataRequestsPerIpPerMinute": 0 }
#   "network": { "natTraversal": false }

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
- In Docker (Engine 28 or newer), attach the inference engine only to a bridge network (`engine_net`) that sets both `internal: true` and `com.docker.network.bridge.gateway_mode_ipv4: isolated`, so the bridge has no default gateway and no host bridge IP.
- Mount model weights read-only, set `HF_HUB_OFFLINE=1` so the engine does not download files at runtime, disable core dumps (`ulimit -c 0`), and run the seller with `ANTSEED_CONTENT_FREE_LOGS=1` and `--no-dashboard`.

## macOS setup

Create a non-admin `antseed` account with its own data and config under `/Users/antseed`, keep root-owned read-only model weights outside `/Users/antseed` (such as `/opt/antseed/models`), disable core dumps, and keep the local inference server bound to loopback (`127.0.0.1:8080`).

```bash
# 1. Create a dedicated standard (non-admin) macOS account
sudo sysadminctl -addUser antseed -fullName "Antseed Seller" -home /Users/antseed -password -

# 2. Create a private state directory under /Users/antseed, a root-owned read-only
#    weights directory outside /Users/antseed, install the local-llm provider plugin
#    into /Users/antseed/.antseed/plugins, and add a service
sudo -u antseed mkdir -m 0700 -p /Users/antseed/data
sudo install -d -o root -g wheel -m 0755 /opt/antseed/models
# Install model files as root with 0644 permissions so the `antseed` user can read but not modify or replace them:
# sudo install -o root -g wheel -m 0644 /path/to/<model-file>.gguf /opt/antseed/models/<model-file>.gguf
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
    --model /opt/antseed/models/<model-file>.gguf
'

# 4. Enable a fail-closed VPN kill switch before starting the seller.
#    - Direct inbound P2P (`antseed seller start`): use a WireGuard provider that supports
#      inbound port forwarding with its kill switch enabled, or enforce a macOS pf / router
#      egress policy that drops non-tunnel traffic from the `antseed` user.
#    - Outbound-only colony pool workers (or setups with a separately permitted VPS tunnel):
#      Mullvad Lockdown mode (`mullvad lockdown-mode set on`) blocks all non-tunnel traffic.
#    Without a kill switch, periodic DHT announcements can fall back to your residential
#    connection if the tunnel drops.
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

Verify that your macOS VPN fails closed while the seller is running:

1. Identify your active physical uplink before connecting the VPN (for example `route -n get default | awk '/interface:/{print $2}'` or `networksetup -listallhardwareports`; this is often `en0` on Wi-Fi, or `en1`/`en5`/`en7` on Ethernet or Thunderbolt adapters).
2. Disconnect the VPN tunnel temporarily and confirm that an active outbound probe from the `antseed` account fails immediately (for example `sudo -iu antseed curl --max-time 5 https://am.i.mullvad.net/ip` returns an error instead of your residential IP).
3. Watch your physical interface with `sudo tcpdump -n -i <your-physical-interface> 'udp port <dht-port> or tcp port <signaling-port>'` (defaults `6881` and `6882`) while triggering a DHT announce (restart the seller or wait across its 5-minute reannounce interval) and confirm zero packets leave the physical interface, then reconnect the tunnel.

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

# 3. Create a dedicated user and persistent state directory
pct exec 210 -- useradd --system --create-home --shell /usr/sbin/nologin antseed
pct exec 210 -- install -d -o antseed -g antseed -m 0700 /var/lib/antseed
```

Enable the Proxmox container firewall on `eth0` with default-drop inbound rules and outbound rules limited to your WireGuard endpoint or forwarder. Bind your local inference server inside the container to `127.0.0.1:8080`, pass `--data-dir /var/lib/antseed --config /etc/antseed/config.json`, and start both the engine and seller as `antseed` with zero core dumps enforced in the actual process launch path (PAM `/etc/security/limits.d` does not apply to systemd services or direct `pct exec` launches):

- In systemd service units for both the inference engine and seller, set `LimitCORE=0` under `[Service]`.
- When launching directly from a shell or `pct exec`, run `ulimit -c 0` inside the launch shell before starting each process.
- Pass `ANTSEED_CONTENT_FREE_LOGS=1` and `--no-dashboard` to the seller.

After starting both the engine and seller as `antseed`, verify both running processes report soft and hard core limits of `0`:

```bash
pct exec 210 -- bash -c '
  pids=$(pgrep -u antseed) || { echo "no antseed processes running" >&2; exit 1; }
  for pid in $pids; do
    printf "pid=%s (%s) " "$pid" "$(cat /proc/$pid/comm)"
    grep "Max core file size" "/proc/$pid/limits"
  done
'
```

## Docker setup with WireGuard

Use the compose template at [`deploy/operator-hardening/docker-compose.vpn.yml`](https://github.com/Antseed/antseed/blob/main/deploy/operator-hardening/docker-compose.vpn.yml):

- **`vpn`** runs digest-pinned Gluetun with WireGuard (`VPN_INTERFACE=wg0`), a firewall kill switch, and a healthcheck. It attaches to `default` for the WireGuard tunnel and `engine_net` (`internal: true`, `com.docker.network.bridge.gateway_mode_ipv4: isolated`) to reach the inference engine. Setting `dns: ["127.0.0.1"]` keeps the container root filesystem read-only (where Docker Engine 28 mounts `/etc/resolv.conf` read-only) while forcing Docker's embedded resolver to forward external DNS lookups to Gluetun's DoT listener inside `vpn`'s kill-switched namespace instead of the host's resolver; use a numeric WireGuard `Endpoint` IP in `wg0.conf` so tunnel bootstrap needs no pre-tunnel DNS. Because `seller` shares `vpn`'s network namespace and Gluetun's DoT listener binds wildcard `:53`, the template binds Gluetun's HTTP control server to `127.0.0.1:8000` with request logging off, mounts a root-only `gluetun-auth.toml` into `vpn` alone so `seller` cannot stop the VPN or restart the firewall, and mounts `gluetun-post-rules.txt` at `/iptables/post-rules.txt` to drop non-loopback UDP/TCP port `53` so `engine` cannot send DNS queries out through `vpn`. The `extra_hosts` entry lets the seller resolve `engine` directly without DNS. See the template for the exact settings Gluetun needs to run with a read-only root filesystem.
- **`seller`** shares `vpn`'s network namespace (`network_mode: "service:vpn"`), waits for `vpn` to pass its healthcheck (`condition: service_healthy`), starts `seller start --no-dashboard` with `ANTSEED_CONTENT_FREE_LOGS=1` and `ANTSEED_SKIP_PLUGIN_UPDATE_CHECK=1`, and reaches the engine at `LOCAL_LLM_BASE_URL=http://engine:8080`. Omit `baseUrl` on your `local-llm` provider in `config.json` (or set it to `http://engine:8080`), because `config.json`'s `baseUrl` overrides `LOCAL_LLM_BASE_URL`. Keep `HOME=/home/antseed` separate from `ANTSEED_DATA_DIR=/var/lib/antseed` and bake `@antseed/provider-local-llm` into `/home/antseed/.antseed/plugins` owned by `10001:10001` (matching the `seller` service's `user: "10001:10001"` setting) so startup needs no runtime npm installs and image upgrades are never shadowed by stale plugins on the persistent data volume.
- **`engine`** runs your OpenAI-compatible local inference image attached **only** to `engine_net`. Setting both `internal: true` and `com.docker.network.bridge.gateway_mode_ipv4: isolated` (requires Docker Engine 28 or newer) removes the host IP from the bridge, so host processes cannot reach `engine` directly and `engine` cannot reach host-bound listeners or the internet, while `seller` and `engine` communicate over the isolated L2 bridge. The container runs read-only with `HF_HUB_OFFLINE=1`, read-only `/weights`, `cap_drop: [ALL]`, `no-new-privileges:true`, `ulimits.core: 0`, and `logging.driver: none`, and avoids overriding `entrypoint` so distroless images work unchanged.

If your host runs Docker Engine older than 28 and rejects `com.docker.network.bridge.gateway_mode_ipv4: isolated`, remove `driver_opts` from `engine_net` and add host `iptables` or `nftables` rules that drop `INPUT` and `OUTPUT` traffic on the `engine_net` bridge interface.

:::warning Keep `ANTSEED_DATA_DIR` on a persistent volume
The template mounts the named volume `antseed_data` at `/var/lib/antseed` for `ANTSEED_DATA_DIR`, while keeping `HOME` at `/home/antseed` inside the immutable image. Never replace `antseed_data` with `tmpfs`: a container restart would delete `identity.key` and unsettled payment channels in `payments/sessions.db`. To keep `identity.key` encrypted at rest, see [Protecting wallet keys](/docs/gateway/wallet-keys/).
:::

This template requires **rootful Docker** (Engine 28 or newer), where container UID `0` maps to host UID `0` and container UID `10001` maps to host UID `10001`. Keep `wg0.conf`, `gluetun-auth.toml`, `gluetun-post-rules.txt`, `config.json`, and `stack.env` in a host directory outside the repository (such as `/etc/antseed-vpn`) so operator credentials never sit inside a git checkout. Set directory and file permissions before starting the stack:

```bash
# 1. Create a host directory outside the repository (0711 allows traversal without listing),
#    install wg0.conf (vpn UID 0) and config.json (seller UID 10001) with 0600 mode, and
#    atomically write gluetun-auth.toml and gluetun-post-rules.txt (vpn UID 0 only)
sudo install -d -o 0 -g 0 -m 0711 /etc/antseed-vpn
sudo install -o 0 -g 0 -m 0600 /path/to/wg0.conf /etc/antseed-vpn/wg0.conf
sudo sh -ec '
  umask 077
  key=$(openssl rand -hex 32)
  [ -n "$key" ]
  auth_tmp=""
  rules_tmp=""
  trap "rm -f \"\$auth_tmp\" \"\$rules_tmp\"" EXIT
  auth_tmp=$(mktemp /etc/antseed-vpn/.gluetun-auth.XXXXXX)
  rules_tmp=$(mktemp /etc/antseed-vpn/.gluetun-post-rules.XXXXXX)
  printf "[[roles]]\nname = \"deny-all\"\nauth = \"apikey\"\napikey = \"%s\"\nroutes = []\n" "$key" > "$auth_tmp"
  printf "iptables -I INPUT 1 ! -i lo -p udp --dport 53 -j DROP\niptables -I INPUT 1 ! -i lo -p tcp --dport 53 -j DROP\n" > "$rules_tmp"
  chown 0:0 "$auth_tmp" "$rules_tmp"
  chmod 0600 "$auth_tmp" "$rules_tmp"
  mv -f "$auth_tmp" /etc/antseed-vpn/gluetun-auth.toml
  mv -f "$rules_tmp" /etc/antseed-vpn/gluetun-post-rules.txt
  trap - EXIT
'
sudo install -o 10001 -g 10001 -m 0600 /path/to/seller-config.json /etc/antseed-vpn/config.json

# Make sure UID 10001 can read host model weights (and owns /home/antseed/.antseed/plugins and /var/lib/antseed in your seller image)
chmod -R a+rX /srv/models/weights

# 2. Pin each image by its 64-hex digest and point SECRETS_DIR and WEIGHTS_DIR at host paths outside the repo
#    (stack.env holds only image digests and directory paths, never private keys or API credentials)
sudo tee /etc/antseed-vpn/stack.env >/dev/null <<'EOF'
SECRETS_DIR=/etc/antseed-vpn
ANTSEED_SELLER_IMAGE=<registry>/<your-antseed-seller-image>
ANTSEED_SELLER_IMAGE_SHA256=<64-hex-seller-digest>
LOCAL_LLM_IMAGE=<registry>/<your-local-llm-image>
LOCAL_LLM_IMAGE_SHA256=<64-hex-engine-digest>
WEIGHTS_DIR=/srv/models/weights
EOF
sudo chmod 0644 /etc/antseed-vpn/stack.env

# 3. Start the isolated stack
docker compose -f deploy/operator-hardening/docker-compose.vpn.yml --env-file /etc/antseed-vpn/stack.env up -d
```

Gluetun `v3.40.0` installs an unauthenticated `public` role when `/gluetun/auth/config.toml` is empty or defines no `[[roles]]` entries. Writing `gluetun-auth.toml` atomically with a single `deny-all` role (`auth = "apikey"`, `routes = []`) overrides that default so every route on `127.0.0.1:8000` returns `401 Unauthorized` and never leaves an empty file on disk if key generation fails. Mounting `gluetun-auth.toml` into `vpn` alone also keeps the API key unreadable to `seller` if you later add a read-only route to `routes`. The `gluetun-post-rules.txt` file runs at the end of Gluetun's firewall setup and drops non-loopback UDP and TCP port `53` traffic (`! -i lo`), keeping loopback DNS working for `seller` while blocking `engine` from reaching Gluetun's wildcard `:53` DoT listener over `engine_net`.

### Direct inbound P2P and VPS forwarding

- **Outbound-only colony pool workers:** leave `FIREWALL_VPN_INPUT_PORTS` commented out so no inbound VPN ports are opened, and override the `seller` service image and command to run `antseed-pool-worker` against `http://engine:8080` (see [Run a colony pool worker](/docs/local-ai/worker/)).
- **VPS-forwarded sellers (`antseed seller forward`):** this Compose template does not set up an inbound VPS-to-seller TLS route by itself. Because `antseed seller forward` initiates a new verified TLS connection from the VPS to `--to` rather than receiving a reverse tunnel from the seller, and Gluetun's firewall drops unsolicited inbound traffic to `seller` (`network_mode: "service:vpn"`), leaving ingress closed prevents the VPS from reaching the seller behind NAT. To front this stack with `antseed seller forward`, configure an explicit private route into `vpn`'s network namespace: either terminate `wg0.conf` directly at your VPS, run the Layer-4 TLS terminator in `network_mode: "service:vpn"` forwarding to `127.0.0.1:6882`, and open its TLS port in `FIREWALL_VPN_INPUT_PORTS`; or expose `vpn:6882` to a separate Layer-4 TLS terminator over a dedicated private Docker network allowed by Gluetun's `FIREWALL_INPUT_PORTS` (and `FIREWALL_OUTBOUND_SUBNETS` if off-subnet). Verify an end-to-end buyer handshake through the VPS, not only that the VPS accepts TCP.
- **Direct inbound P2P over VPN port forwarding:** if you use a WireGuard provider that supports inbound port forwarding (such as AirVPN or ProtonVPN), match your seller listeners to the provider-assigned ports:

1. Obtain the assigned inbound TCP port (and UDP port, if your provider forwards UDP separately) from your WireGuard provider.
2. Set `network.signalingPort` (and `network.dhtPort` if forwarding UDP DHT) in `/etc/antseed-vpn/config.json` to match those assigned port numbers. The seller defaults to UDP `6881` and TCP `6882`, and Gluetun does not remap ports. Providers that forward both TCP and UDP on one port can use the same number for both keys.
3. Uncomment `FIREWALL_VPN_INPUT_PORTS` on `vpn` in `deploy/operator-hardening/docker-compose.vpn.yml` and list those exact assigned port numbers (comma-separated when using more than one port).
4. Set `seller.publicAddress` in `/etc/antseed-vpn/config.json` to `<vpn-exit-ip>:<forwarded-tcp-port>` so buyers dial the forwarded endpoint:

   ```json
   {
     "network": {
       "signalingPort": 41234,
       "dhtPort": 41235
     },
     "seller": {
       "publicAddress": "<vpn-exit-ip>:41234"
     }
   }
   ```

5. Verify reachability from outside the tunnel by probing `<vpn-exit-ip>:<forwarded-tcp-port>` from an external host (for example `nc -vz <vpn-exit-ip> <forwarded-tcp-port>`) and confirming an end-to-end buyer handshake succeeds.

### Verify container, bridge, DNS, and control-API isolation

Define the `stack()` shell helper once below, then run the remaining Compose verification commands in that same shell. Verify from the host that `engine` is attached only to `engine_net`, that `engine_net` is marked `internal=true` with `gateway_mode_ipv4=isolated`, that `engine`'s root filesystem is read-only, and that `vpn` pins DNS to `127.0.0.1` (works on distroless images without a shell):

```bash
stack() {
  docker compose -f deploy/operator-hardening/docker-compose.vpn.yml --env-file /etc/antseed-vpn/stack.env "$@"
}

VPN_ID=$(stack ps -q vpn)
ENGINE_ID=$(stack ps -q engine)
docker inspect -f 'networks={{range $k, $_ := .NetworkSettings.Networks}}{{$k}} {{end}}readonly={{.HostConfig.ReadonlyRootfs}}' "$ENGINE_ID"
NET_NAME=$(docker inspect -f '{{range $k, $_ := .NetworkSettings.Networks}}{{$k}}{{end}}' "$ENGINE_ID")
docker network inspect -f 'internal={{.Internal}} gateway_mode_ipv4={{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}' "$NET_NAME"
docker inspect -f 'vpn_dns={{.HostConfig.Dns}}' "$VPN_ID"
```

The container inspection prints the Compose project's `engine_net` network name and `readonly=true`. The network inspection prints `internal=true` and `gateway_mode_ipv4=isolated`, and the VPN inspection prints `vpn_dns=[127.0.0.1]`. To confirm the host boundary end to end, test `curl --connect-timeout 3 http://172.30.0.10:8080` from the host: the connection fails because the host has no IP or route on `engine_net`, while `seller` reaches `http://engine:8080` over the isolated bridge and advertises your `local-llm` models.

In the same shell, confirm that `seller` cannot use Gluetun's loopback control API to stop the VPN, alter DNS, or trigger restarts, and that `vpn`'s firewall drops non-loopback port `53` traffic from `engine_net`:

```bash
stack exec seller node -e "
  Promise.all([
    fetch('http://127.0.0.1:8000/v1/vpn/status', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'stopped' }),
    }),
    fetch('http://127.0.0.1:8000/v1/dns/status', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'stopped' }),
    }),
    fetch('http://127.0.0.1:8000/openvpn/actions/restart'),
  ]).then((responses) => {
    const statuses = responses.map((res) => res.status);
    console.log('control_api_statuses=' + statuses.join(','));
    if (statuses.some((status) => status !== 401)) process.exit(1);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
"

stack exec vpn sh -c '(iptables -S INPUT 2>/dev/null; iptables-legacy -S INPUT 2>/dev/null) | sort -u | grep -- "--dport 53"'
```

The first command prints `control_api_statuses=401,401,401` and exits `0`. The second prints the two `! -i lo ... --dport 53 -j DROP` rules (for UDP and TCP) in `vpn`'s `INPUT` chain.

Verify that seller DNS routes through the VPN and fails closed when the tunnel drops (run these Compose commands in the same shell where `stack()` is defined):

```bash
# 1. With the tunnel up, confirm an external hostname resolves from seller's shared namespace:
stack exec seller node -e "require('node:dns').promises.lookup('mainnet.base.org').then(console.log)"

# 2. In a second terminal on the host, watch your physical uplink for any DNS or DoT leak:
sudo tcpdump -n -i <your-host-uplink> 'port 53 or port 853'

# 3. Drop the WireGuard interface inside vpn's network namespace (works without iproute2 inside
#    the vpn container) and immediately test a fresh, uncached hostname from seller before
#    Gluetun's healthcheck restarts wg0:
VPN_ID=$(stack ps -q vpn)
sudo nsenter -t "$(docker inspect -f '{{.State.Pid}}' "$VPN_ID")" -n ip link set wg0 down && \
stack exec seller node -e "require('node:dns').promises.lookup('sepolia.base.org').then(console.log)"

# 4. Restore the tunnel and reattach seller to vpn's network namespace after verifying the
#    lookup failed with zero packets on <your-host-uplink>:
stack up -d --force-recreate vpn seller
```

## See also

- [Privacy and verification](/docs/local-ai/privacy/): threat model and limits for local AI workers.
- [Run a TEE-attested seller](/docs/provide/tee/): hardware-encrypted Intel TDX seller deployment.
- [Seller configuration](/docs/provide/config/): `publicAddress`, `maxInboundConnectionsPerIp`, and `local-llm` settings.
- [Protecting wallet keys](/docs/gateway/wallet-keys/): encrypting `identity.key` with `ANTSEED_PASSPHRASE` or `ANTSEED_PASSPHRASE_FILE`.
- [Flags and environment variables](/docs/flags/): `ANTSEED_CONFIG`, `ANTSEED_DATA_DIR`, and `ANTSEED_SKIP_PLUGIN_UPDATE_CHECK`.
