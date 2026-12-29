// Structural checks for deploy/operator-hardening/docker-compose.vpn.yml and its guide.
// Uses only Node.js built-ins so it runs in any checkout without installing dependencies:
//
//   node --test deploy/operator-hardening/compose.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const COMPOSE_URL = new URL('./docker-compose.vpn.yml', import.meta.url);
const GUIDE_URL = new URL('../../apps/website/docs/provide/operator-hardening.md', import.meta.url);
const DOCS_DIR = new URL('../../apps/website/docs/', import.meta.url);

const composeText = readFileSync(COMPOSE_URL, 'utf8');
const guideText = readFileSync(GUIDE_URL, 'utf8');

/** Walk unquoted characters in YAML text; stop early if visit(ch, index) returns true. */
function scanUnquoted(text, visit) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") { i += 1; continue; }
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (visit(ch, i) === true) {
      return { unclosedQuote: false };
    }
  }
  return { unclosedQuote: inSingle || inDouble };
}

/** Strip YAML comments outside quotes while preserving '#' inside quoted strings. */
function stripComment(line) {
  let commentStart = -1;
  scanUnquoted(line, (ch, i) => {
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      commentStart = i;
      return true;
    }
    return false;
  });
  return (commentStart === -1 ? line : line.slice(0, commentStart)).trimEnd();
}

/** Index of the first YAML mapping ':' (outside quotes and followed by space or EOL), or -1. */
function findMappingColon(text) {
  let colonIndex = -1;
  scanUnquoted(text, (ch, i) => {
    if (ch === ':' && (i + 1 === text.length || text[i + 1] === ' ')) {
      colonIndex = i;
      return true;
    }
    return false;
  });
  return colonIndex;
}

/** Split a flow collection body on top-level commas, respecting quotes and nested brackets/braces. */
function splitFlowItems(body) {
  const items = [];
  let start = 0;
  let depth = 0;
  const { unclosedQuote } = scanUnquoted(body, (ch, i) => {
    if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth < 0) throw new SyntaxError(`Unexpected closing bracket in flow collection: "${body}"`);
    } else if (ch === ',' && depth === 0) {
      items.push(body.slice(start, i).trim());
      start = i + 1;
    }
    return false;
  });
  if (unclosedQuote || depth !== 0) {
    throw new SyntaxError(`Unclosed quote or bracket in flow collection: "${body}"`);
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) items.push(tail);
  return items;
}

function unquote(raw) {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\(["\\nt])/g, (_, ch) => ({ '"': '"', '\\': '\\', n: '\n', t: '\t' }[ch]));
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return raw;
}

function parseScalar(raw, lineNo) {
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const body = raw.slice(1, -1).trim();
    return body ? splitFlowItems(body).map((item) => parseScalar(item, lineNo)) : [];
  }
  if (raw.startsWith('{') && raw.endsWith('}')) {
    const body = raw.slice(1, -1).trim();
    const obj = {};
    if (!body) return obj;
    for (const entry of splitFlowItems(body)) {
      const colon = findMappingColon(entry);
      if (colon === -1) throw new SyntaxError(`Line ${lineNo}: invalid flow mapping entry "${entry}"`);
      const key = unquote(entry.slice(0, colon).trim());
      if (Object.hasOwn(obj, key)) throw new SyntaxError(`Line ${lineNo}: duplicate key "${key}"`);
      obj[key] = parseScalar(entry.slice(colon + 1).trim(), lineNo);
    }
    return obj;
  }
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return unquote(raw);
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null' || raw === '~') return null;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  return raw;
}

/** Strict zero-dependency parser for block/flow YAML mappings, sequences, and scalars. */
function parseYaml(source) {
  const tokens = [];
  for (const [idx, rawLine] of source.split(/\r?\n/).entries()) {
    const lineNo = idx + 1;
    const stripped = stripComment(rawLine);
    if (!stripped.trim()) continue;
    const leading = stripped.match(/^[ \t]*/)[0];
    if (leading.includes('\t')) throw new SyntaxError(`Line ${lineNo}: tabs are not allowed in indentation`);
    tokens.push({ lineNo, indent: leading.length, text: stripped.slice(leading.length) });
  }

  function isSeqLine(token) {
    return token.text === '-' || token.text.startsWith('- ');
  }

  function parseNode(pos, indent) {
    return isSeqLine(tokens[pos]) ? parseSequence(pos, indent) : parseMapping(pos, indent);
  }

  function parseBlockValue(raw, lineNo, pos, indent, { allowIndentlessSequence = false } = {}) {
    if (raw) return { value: parseScalar(raw, lineNo), nextPos: pos };
    const next = tokens[pos];
    if (
      next && (
        next.indent > indent ||
        (allowIndentlessSequence && next.indent === indent && isSeqLine(next))
      )
    ) {
      return parseNode(pos, next.indent);
    }
    return { value: null, nextPos: pos };
  }

  function parseSequence(pos, indent) {
    const arr = [];
    while (pos < tokens.length && tokens[pos].indent === indent && isSeqLine(tokens[pos])) {
      const { lineNo, text } = tokens[pos];
      const rest = text.slice(1).trimStart();
      pos += 1;
      if (!rest) {
        const child = parseBlockValue('', lineNo, pos, indent);
        arr.push(child.value);
        pos = child.nextPos;
        continue;
      }
      const colon = findMappingColon(rest);
      if (colon !== -1 && !rest.startsWith('"') && !rest.startsWith("'")) {
        const item = {};
        const key = unquote(rest.slice(0, colon).trim());
        const rawVal = rest.slice(colon + 1).trim();
        const itemIndent = indent + 2;
        const parsed = parseBlockValue(rawVal, lineNo, pos, itemIndent);
        item[key] = parsed.value;
        pos = parsed.nextPos;
        if (pos < tokens.length && tokens[pos].indent === itemIndent && !isSeqLine(tokens[pos])) {
          const extra = parseMapping(pos, itemIndent);
          for (const [k, v] of Object.entries(extra.value)) {
            if (Object.hasOwn(item, k)) throw new SyntaxError(`Line ${lineNo}: duplicate key "${k}"`);
            item[k] = v;
          }
          pos = extra.nextPos;
        }
        arr.push(item);
      } else {
        arr.push(parseScalar(rest, lineNo));
      }
    }
    return { value: arr, nextPos: pos };
  }

  function parseMapping(pos, indent) {
    const obj = {};
    while (pos < tokens.length && tokens[pos].indent === indent) {
      const { lineNo, text } = tokens[pos];
      if (isSeqLine(tokens[pos])) throw new SyntaxError(`Line ${lineNo}: unexpected sequence item`);
      const colon = findMappingColon(text);
      if (colon === -1) throw new SyntaxError(`Line ${lineNo}: expected "key: value", got "${text}"`);
      const key = unquote(text.slice(0, colon).trim());
      if (Object.hasOwn(obj, key)) throw new SyntaxError(`Line ${lineNo}: duplicate key "${key}"`);
      const rawVal = text.slice(colon + 1).trim();
      pos += 1;
      const parsed = parseBlockValue(rawVal, lineNo, pos, indent, { allowIndentlessSequence: true });
      obj[key] = parsed.value;
      pos = parsed.nextPos;
    }
    return { value: obj, nextPos: pos };
  }

  if (tokens.length === 0) return {};
  const result = parseNode(0, tokens[0].indent);
  if (result.nextPos !== tokens.length) {
    throw new SyntaxError(`Line ${tokens[result.nextPos].lineNo}: unexpected indentation`);
  }
  return result.value;
}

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
    service.tmpfs?.some((mount) => mount.startsWith('/tmp:') && mount.includes('noexec') && mount.includes('nosuid')),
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

test('vpn service enforces read-only Gluetun firewall kill-switch, DoT port binding, healthcheck, and engine_net bridge access', () => {
  const { vpn } = compose.services;
  assertServiceHardening('vpn', vpn);
  assert.equal(vpn.environment.PUID, '0');
  assert.equal(vpn.environment.PGID, '0');
  assert.equal(vpn.environment.PUBLICIP_FILE, '/tmp/ip');
  assert.equal(vpn.environment.FIREWALL_ENABLED_DISABLING_IT_SHOOTS_YOU_IN_YOUR_FOOT, 'on');
  assert.equal(vpn.environment.DOT, 'on');
  assert.equal(vpn.environment.STORAGE_FILEPATH, '/tmp/servers.json');
  assert.equal(vpn.environment.VPN_TYPE, 'wireguard');
  assert.deepEqual(vpn.cap_add, ['NET_ADMIN', 'NET_BIND_SERVICE']);
  assert.deepEqual(vpn.devices, ['/dev/net/tun:/dev/net/tun']);
  assert.ok(
    vpn.volumes.some((mount) => mount.includes('${SECRETS_DIR:?') && mount.endsWith('/wg0.conf:/gluetun/wireguard/wg0.conf:ro')),
    'vpn must mount wg0.conf read-only from required SECRETS_DIR outside the checkout',
  );
  assert.ok(vpn.tmpfs.some((mount) => mount.startsWith('/run:') && mount.includes('noexec') && mount.includes('nosuid')));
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

  assert.equal(seller.environment.HOME, '/home/antseed');
  assert.equal(seller.environment.ANTSEED_DATA_DIR, '/var/lib/antseed');
  assert.notEqual(seller.environment.HOME, seller.environment.ANTSEED_DATA_DIR, 'HOME plugins must stay separate from persistent ANTSEED_DATA_DIR');
  assert.equal(seller.environment.ANTSEED_CONFIG, '/etc/antseed/config.json');
  assert.equal(seller.environment.ANTSEED_CONTENT_FREE_LOGS, '1');
  assert.equal(seller.environment.ANTSEED_SKIP_PLUGIN_UPDATE_CHECK, '1');
  assert.equal(seller.environment.ANTSEED_NO_UPDATE_CHECK, '1');
  assert.equal(seller.environment.ANTSEED_TELEMETRY, '0');
  assert.equal(seller.environment.DO_NOT_TRACK, '1');
  assert.equal(seller.environment.LOCAL_LLM_BASE_URL, 'http://engine:8080');

  assert.ok(Object.hasOwn(compose.volumes, 'antseed_data'), 'antseed_data must be a declared persistent volume');
  assert.ok(seller.volumes.includes('antseed_data:/var/lib/antseed'), 'seller must mount persistent antseed_data at /var/lib/antseed');
  assert.ok(
    seller.volumes.some((mount) => mount.includes('${SECRETS_DIR:?') && mount.endsWith('/config.json:/etc/antseed/config.json:ro')),
    'seller config must be mounted read-only from required SECRETS_DIR outside the checkout',
  );
  assert.equal(
    seller.tmpfs.some((mount) => mount.startsWith('/var/lib/antseed')),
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
});

test('operator hardening guide matches isolated bridge, external secrets, rootful ownership, and VPN port forwarding', () => {
  assert.match(guideText, /com\.docker\.network\.bridge\.gateway_mode_ipv4/, 'guide must document isolated bridge gateway mode');
  assert.match(guideText, /gateway_mode_ipv4=isolated/, 'guide verification must check isolated gateway mode');
  assert.doesNotMatch(
    guideText,
    /deploy\/operator-hardening\/(?:wg0\.conf|config\.json|\.env)\b/,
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
