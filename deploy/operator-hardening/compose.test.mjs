// Structural checks for deploy/operator-hardening/docker-compose.vpn.yml and its guide.
// Uses only Node.js built-ins so it runs in any checkout without installing dependencies:
//
//   node --test deploy/operator-hardening/compose.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './compose-yaml.mjs';

const COMPOSE_URL = new URL('./docker-compose.vpn.yml', import.meta.url);
const GUIDE_URL = new URL('../../apps/website/docs/provide/operator-hardening.md', import.meta.url);
const DOCS_DIR = new URL('../../apps/website/docs/', import.meta.url);

const composeText = readFileSync(COMPOSE_URL, 'utf8');
const guideText = readFileSync(GUIDE_URL, 'utf8');

const compose = parseYaml(composeText);

// Compose can test that a variable is set, not what it holds. So the template writes "@sha256:"
// itself, and what follows is a digest, a variable Compose requires, or one that defaults to a digest.
const DIGEST = /@sha256:(?:[0-9a-f]{64}|\$\{[A-Z0-9_]+:\?[^}]+\}|\$\{[A-Z0-9_]+:-[0-9a-f]{64}\})$/;

function collectRequiredVariables(value, out = []) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\$\{([A-Z0-9_]+):\?([^}]+)\}/g)) {
      out.push({ name: match[1], message: match[2] });
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectRequiredVariables(item, out);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) collectRequiredVariables(child, out);
  }
  return out;
}

const isHardenedTmpfs = (mount, path) =>
  mount.startsWith(`${path}:`) && mount.includes('noexec') && mount.includes('nosuid');

const stripVarErrorText = (value) => value.replace(/:\?[^}]+(?=\})/g, '');
const GLUETUN_SECRET_PATH = /gluetun-auth\.toml|gluetun-post-rules\.txt|\/gluetun\b|\/iptables\b|wg0\.conf/;

function assertServiceHardening(name, service) {
  assert.equal(service.read_only, true, `${name}: root filesystem must be read-only`);
  assert.deepEqual(service.cap_drop, ['ALL'], `${name}: must drop all Linux capabilities`);
  assert.ok(
    service.security_opt?.includes('no-new-privileges:true'),
    `${name}: must set no-new-privileges:true`,
  );
  assert.equal(service.ulimits?.core, 0, `${name}: must disable core dumps`);
  assert.equal(service.logging?.driver, 'none', `${name}: must disable container log driver`);
  assert.ok(
    service.tmpfs?.some((mount) => isHardenedTmpfs(mount, '/tmp')),
    `${name}: must mount /tmp as tmpfs with noexec and nosuid`,
  );
}

test('every service image is pinned by @sha256 digest, publishes no host ports, and avoids checkout-relative bind mounts', () => {
  const serviceNames = Object.keys(compose.services ?? {});
  assert.deepEqual(serviceNames, ['vpn', 'seller', 'engine']);

  for (const [name, service] of Object.entries(compose.services)) {
    assert.equal(typeof service.image, 'string', `${name}: image must be a string`);
    assert.match(service.image, DIGEST, `${name}: "${service.image}" must enforce @sha256 digest syntax`);
    assert.equal(service.ports, undefined, `${name}: must not publish host ports directly`);
    for (const mount of service.volumes ?? []) {
      assert.doesNotMatch(
        mount,
        /^\.\.?\//,
        `${name}: volume "${mount}" must not use a relative repository checkout path`,
      );
    }
  }

  for (const name of ['seller', 'engine']) {
    const img = compose.services[name].image;
    assert.match(img, /^\$\{[A-Z0-9_]+:\?[^}]+\}@sha256:\$\{[A-Z0-9_]+:\?[^}]+\}$/, `${name}: must require explicit operator image and digest`);
  }
});

test('the template declares and documents required image, digest, secrets, and weights variables', () => {
  const required = collectRequiredVariables(compose);
  const uniqueNames = [...new Set(required.map((variable) => variable.name))];

  assert.deepEqual(
    uniqueNames,
    [
      'SECRETS_DIR',
      'ANTSEED_SELLER_IMAGE',
      'ANTSEED_SELLER_IMAGE_SHA256',
      'LOCAL_LLM_IMAGE',
      'LOCAL_LLM_IMAGE_SHA256',
      'WEIGHTS_DIR',
    ],
  );

  for (const { name, message } of required.filter((variable) => variable.name.endsWith('_SHA256'))) {
    assert.match(message, /digest/, `${name}: failure message must ask for a digest`);
    assert.match(message, /tag/, `${name}: failure message must explain why a tag is not enough`);
  }

  for (const { name, message } of required.filter((variable) => variable.name === 'SECRETS_DIR')) {
    assert.match(message, /outside/i, `${name}: failure message must direct operators outside the repository`);
  }

  for (const name of uniqueNames) {
    assert.match(guideText, new RegExp(`^${name}=`, 'm'), `guide env example must set ${name}`);
  }
});

test('vpn service enforces read-only Gluetun firewall kill-switch, DoT port binding, control-API lockdown, healthcheck, and engine_net bridge access', () => {
  const { vpn } = compose.services;
  assertServiceHardening('vpn', vpn);
  assert.equal(vpn.environment.PUID, '0');
  assert.equal(vpn.environment.PGID, '0');
  assert.equal(vpn.environment.PUBLICIP_FILE, '/tmp/ip');
  assert.equal(vpn.environment.FIREWALL_ENABLED_DISABLING_IT_SHOOTS_YOU_IN_YOUR_FOOT, 'on');
  assert.equal(vpn.environment.DOT, 'on');
  assert.equal(vpn.environment.STORAGE_FILEPATH, '/tmp/servers.json');
  assert.equal(vpn.environment.HTTP_CONTROL_SERVER_ADDRESS, '127.0.0.1:8000');
  assert.equal(vpn.environment.HTTP_CONTROL_SERVER_LOG, 'off');
  assert.equal(vpn.environment.HTTP_CONTROL_SERVER_AUTH_CONFIG_FILEPATH, '/gluetun/auth/config.toml');
  assert.equal(vpn.environment.VPN_TYPE, 'wireguard');
  assert.equal(vpn.environment.VPN_INTERFACE, 'wg0');
  assert.deepEqual(vpn.cap_add, ['NET_ADMIN', 'NET_BIND_SERVICE']);
  assert.deepEqual(vpn.devices, ['/dev/net/tun:/dev/net/tun']);
  assert.ok(
    vpn.volumes.some((mount) => mount.includes('${SECRETS_DIR:?') && mount.endsWith('/wg0.conf:/gluetun/wireguard/wg0.conf:ro')),
    'vpn must mount wg0.conf read-only from required SECRETS_DIR outside the checkout',
  );
  assert.ok(
    vpn.volumes.some((mount) => mount.includes('${SECRETS_DIR:?') && mount.endsWith('/gluetun-auth.toml:/gluetun/auth/config.toml:ro')),
    'vpn must mount gluetun-auth.toml read-only from required SECRETS_DIR outside the checkout',
  );
  assert.ok(
    vpn.volumes.some((mount) => mount.includes('${SECRETS_DIR:?') && mount.endsWith('/gluetun-post-rules.txt:/iptables/post-rules.txt:ro')),
    'vpn must mount gluetun-post-rules.txt read-only from required SECRETS_DIR to drop non-loopback port 53 queries',
  );
  assert.ok(vpn.tmpfs.some((mount) => isHardenedTmpfs(mount, '/run')));
  assert.deepEqual(vpn.dns, ['127.0.0.1'], 'vpn must direct Docker embedded DNS to Gluetun inside the VPN namespace');
  assert.deepEqual(vpn.networks, ['default', 'engine_net']);
  assert.deepEqual(vpn.extra_hosts, ['engine:${ENGINE_IPV4:-172.30.0.10}']);
  assert.deepEqual(vpn.healthcheck.test, ['CMD', '/gluetun-entrypoint', 'healthcheck']);
});

test('seller shares vpn namespace, waits for vpn health, separates HOME from persistent ANTSEED_DATA_DIR, and disables telemetry/updates', () => {
  const { seller } = compose.services;
  assertServiceHardening('seller', seller);
  assert.equal(seller.network_mode, 'service:vpn');
  assert.equal(seller.depends_on?.vpn?.condition, 'service_healthy');
  assert.deepEqual(seller.command, ['seller', 'start', '--no-dashboard']);
  assert.equal(seller.user, '10001:10001');

  const dataDir = seller.environment.ANTSEED_DATA_DIR;
  assert.equal(seller.environment.HOME, '/home/antseed');
  assert.equal(dataDir, '/var/lib/antseed');
  assert.notEqual(seller.environment.HOME, dataDir, 'HOME plugins must stay separate from persistent ANTSEED_DATA_DIR');
  assert.equal(seller.environment.ANTSEED_CONFIG, '/etc/antseed/config.json');
  assert.equal(seller.environment.ANTSEED_CONTENT_FREE_LOGS, '1');
  assert.equal(seller.environment.ANTSEED_SKIP_PLUGIN_UPDATE_CHECK, '1');
  assert.equal(seller.environment.ANTSEED_NO_UPDATE_CHECK, '1');
  assert.equal(seller.environment.ANTSEED_TELEMETRY, '0');
  assert.equal(seller.environment.DO_NOT_TRACK, '1');
  assert.equal(seller.environment.LOCAL_LLM_BASE_URL, 'http://engine:8080');

  assert.ok(Object.hasOwn(compose.volumes, 'antseed_data'), 'antseed_data must be a declared persistent volume');
  assert.ok(seller.volumes.includes(`antseed_data:${dataDir}`), 'seller must mount persistent antseed_data at /var/lib/antseed');
  assert.ok(
    seller.volumes.some((mount) => mount.includes('${SECRETS_DIR:?') && mount.endsWith('/config.json:/etc/antseed/config.json:ro')),
    'seller config must be mounted read-only from required SECRETS_DIR outside the checkout',
  );
  for (const mount of seller.volumes) {
    const cleaned = stripVarErrorText(mount);
    if (cleaned.includes('SECRETS_DIR')) {
      assert.ok(
        cleaned.endsWith('/config.json:/etc/antseed/config.json:ro'),
        `seller SECRETS_DIR mount "${mount}" must only expose config.json read-only`,
      );
    }
    assert.doesNotMatch(
      cleaned,
      GLUETUN_SECRET_PATH,
      `seller volume "${mount}" must never mount Gluetun auth, post-rules, or WireGuard keys`,
    );
  }
  assert.equal(
    seller.tmpfs.some((mount) => mount.startsWith(dataDir)),
    false,
    'ANTSEED_DATA_DIR must never be mounted on tmpfs',
  );
});

test('engine is isolated on internal host-isolated engine_net with read-only rootfs and distroless compatibility', () => {
  const { engine } = compose.services;
  assertServiceHardening('engine', engine);
  assert.deepEqual(Object.keys(engine.networks ?? {}), ['engine_net']);
  assert.equal(engine.network_mode, undefined);
  assert.equal(engine.networks.engine_net.ipv4_address, '${ENGINE_IPV4:-172.30.0.10}');

  const engineNet = compose.networks?.engine_net;
  assert.equal(engineNet?.driver, 'bridge', 'engine_net must declare the bridge driver explicitly');
  assert.equal(engineNet?.internal, true, 'engine_net must have internal: true so engine has zero egress');
  assert.equal(
    engineNet?.driver_opts?.['com.docker.network.bridge.gateway_mode_ipv4'],
    'isolated',
    'engine_net must isolate the host bridge gateway so host and engine cannot reach each other directly',
  );
  assert.equal(engineNet?.ipam?.config?.[0]?.subnet, '${ENGINE_SUBNET:-172.30.0.0/24}');

  assert.equal(engine.user, '10001:10001');
  assert.equal(engine.environment.HF_HUB_OFFLINE, '1');
  assert.equal(engine.entrypoint, undefined, 'engine must not hardcode a /bin/sh entrypoint');
  assert.ok(
    engine.volumes.some((mount) => mount.includes('${WEIGHTS_DIR:?') && mount.endsWith(':/weights:ro')),
    'engine must mount WEIGHTS_DIR read-only at /weights',
  );
  for (const mount of engine.volumes) {
    const cleaned = stripVarErrorText(mount);
    assert.equal(
      cleaned.includes('SECRETS_DIR'),
      false,
      `engine volume "${mount}" must never reference SECRETS_DIR`,
    );
    assert.doesNotMatch(
      cleaned,
      GLUETUN_SECRET_PATH,
      `engine volume "${mount}" must never mount Gluetun auth, post-rules, or WireGuard keys`,
    );
  }
});

test('operator hardening guide matches isolated bridge, external secrets, rootful ownership, control-API lockdown, and VPN port forwarding', () => {
  assert.match(guideText, /com\.docker\.network\.bridge\.gateway_mode_ipv4/, 'guide must document isolated bridge gateway mode');
  assert.match(guideText, /gateway_mode_ipv4=isolated/, 'guide verification must check isolated gateway mode');
  assert.doesNotMatch(
    guideText,
    /deploy\/operator-hardening\/(?:wg0\.conf|gluetun-auth\.toml|gluetun-post-rules\.txt|config\.json|\.env)\b/,
    'guide must not instruct placing credentials or env files inside the git checkout',
  );
  assert.match(guideText, /rootful Docker/i, 'guide must state the rootful Docker requirement');
  assert.doesNotMatch(guideText, /rootless/i, 'guide must not include partial contradictory rootless advice');
  for (const key of ['network.signalingPort', 'network.dhtPort', 'seller.publicAddress', 'FIREWALL_VPN_INPUT_PORTS']) {
    assert.ok(guideText.includes(key), `guide must document ${key} for direct inbound VPN port forwarding`);
  }
  assert.match(guideText, /kill switch/i, 'guide must require a fail-closed VPN kill switch on macOS');
  assert.match(guideText, /LimitCORE=0/, 'guide must apply core dump limit in Proxmox process launch path');
  assert.match(guideText, /\/proc\/\$pid\/limits/, 'guide must verify running Proxmox process core limits');
  assert.match(guideText, /end-to-end buyer handshake/i, 'guide must verify an end-to-end buyer handshake for forwarded sellers');
  assert.match(guideText, /vpn_dns=\[127\.0\.0\.1\]/, 'guide must verify vpn HostConfig.Dns points to 127.0.0.1');
  assert.match(guideText, /port 53 or port 853/, 'guide must verify tunnel-down DNS fails closed with no host uplink leak');
  assert.match(guideText, /ip link set wg0 down && \\/, 'guide must abort tunnel-down DNS verification if ip link set wg0 down fails');
  assert.match(guideText, /gluetun-auth\.toml/, 'guide must document mounting external gluetun-auth.toml into vpn');
  assert.match(guideText, /gluetun-post-rules\.txt/, 'guide must document mounting external gluetun-post-rules.txt into vpn');
  assert.match(guideText, /iptables -I INPUT 1 ! -i lo -p udp --dport 53 -j DROP/, 'guide must block non-loopback UDP port 53 to vpn DoT');
  assert.match(guideText, /iptables -I INPUT 1 ! -i lo -p tcp --dport 53 -j DROP/, 'guide must block non-loopback TCP port 53 to vpn DoT');
  assert.match(guideText, /routes = \[\]/, 'guide must configure a deny-all role with routes = [] to override Gluetun v3.40 defaults');
  assert.doesNotMatch(
    guideText,
    /install[^\n]*\/dev\/null[^\n]*gluetun-auth\.toml/,
    'guide must never pre-create a 0-byte gluetun-auth.toml that fails open in Gluetun v3.40',
  );
  assert.match(guideText, /mktemp \/etc\/antseed-vpn\/\.gluetun-auth\.XXXXXX/, 'guide must write gluetun-auth.toml atomically');
  assert.match(guideText, /http:\/\/127\.0\.0\.1:8000\/v1\/vpn\/status/, 'guide must verify seller cannot call Gluetun /v1/vpn/status');
  assert.match(guideText, /control_api_statuses=/, 'guide must assert HTTP 401 on Gluetun control endpoints from seller');
  assert.match(guideText, /iptables -S INPUT[^\n]*--dport 53/, 'guide must verify vpn firewall drops non-loopback DNS queries');
  assert.match(guideText, /stack\(\)/, 'guide verification must define the stack() Compose helper once');
  assert.match(
    composeText,
    /antseed seller forward.*not routed by this template alone[\s\S]*TLS terminator/i,
    'compose comment must state that VPS-forwarded sellers need an explicit private route to a TLS terminator',
  );
});

test('operator hardening guide links only to real Antseed doc slugs with trailing slashes', () => {
  const docsRoot = fileURLToPath(DOCS_DIR);
  const knownSlugs = new Set();
  for (const entry of readdirSync(docsRoot, { recursive: true })) {
    const rel = String(entry);
    if (!/\.(md|mdx)$/.test(rel)) continue;
    const text = readFileSync(join(docsRoot, rel), 'utf8');
    const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    const slug = frontmatter.match(/^slug:\s*(.+?)\s*$/m)?.[1]?.replace(/^["']|["']$/g, '');
    if (slug) {
      const normalized = slug.startsWith('/') ? slug : `/${slug}`;
      knownSlugs.add(`/docs${normalized.endsWith('/') ? normalized : `${normalized}/`}`);
    }
  }

  const docLinks = [...guideText.matchAll(/\]\((\/docs\/[^)]+)\)/g)].map((match) => match[1]);
  assert.ok(docLinks.length >= 3, 'guide should link to related Antseed docs');
  for (const link of docLinks) {
    const [pathOnly] = link.split('#');
    assert.ok(pathOnly.endsWith('/'), `internal doc link "${link}" must use a trailing slash`);
    assert.ok(knownSlugs.has(pathOnly), `internal doc link "${link}" does not match any doc slug`);
  }
});
