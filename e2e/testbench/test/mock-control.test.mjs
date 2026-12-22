import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closeBuyerChannels } from '../lib/chain.mjs';
import { controlClient, createBuyerControl, newToken, startControlServer } from '../lib/control.mjs';
import { buildSyntheticMp4Header, longWriteFile, MAX_LONG_WRITE_TOKENS, MOCK_USAGE, startMock, streamSyntheticMp4, syntheticMp4Sha256 } from '../lib/mock.mjs';
import { createTestbenchApi, parseSse, RAW_TEXT_CAPTURE_LIMIT } from '../lib/tb.mjs';
import { VIDEO_DOWNLOAD_HARD_MAX_BYTES, VIDEO_MOCK_MAX_DURATION_MS } from '../lib/topology.mjs';
import { inspectMp4Download } from '../lib/video.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const { createMp4Inspector } = await import(pathToFileURL(join(repoRoot, 'packages/api-adapter/dist/index.js')).href);

describe('mock upstream', () => {
  it('answers every configured model: models, chat, streaming, images', async () => {
    const mock = await startMock({ models: ['m1', 'm2'], label: 'seller s1' });
    try {
      assert.match(mock.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const models = await (await fetch(`${mock.url}/v1/models`)).json();
      assert.deepEqual(models.data.map((entry) => entry.id).sort(), ['m1', 'm2']);

      const post = (path, body) => fetch(`${mock.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const chat = await (await post('/v1/chat/completions', { model: 'm2', messages: [{ role: 'user', content: 'hi' }] })).json();
      assert.match(chat.choices[0].message.content, /seller s1.*m2/);
      assert.deepEqual(chat.usage, MOCK_USAGE);

      const stream = await post('/v1/chat/completions', { model: 'm1', stream: true, stream_options: { include_usage: true }, messages: [] });
      assert.match(stream.headers.get('content-type'), /text\/event-stream/);
      const parsed = parseSse(await stream.text());
      assert.equal(parsed.done, true);
      assert.match(parsed.content, /m1/);
      assert.deepEqual(parsed.usage, MOCK_USAGE);

      const image = await (await post('/v1/images/generations', { model: 'm1', prompt: 'x' })).json();
      assert.equal(Buffer.from(image.data[0].b64_json, 'base64').subarray(1, 4).toString(), 'PNG');

      const missing = await post('/v1/chat/completions', { model: 'nope', messages: [] });
      assert.equal(missing.status, 404);
      assert.equal((await missing.json()).error.code, 'model_not_found');
      assert.equal(mock.chatCount(), 3);
    } finally {
      await mock.stop();
    }
  });

  it('lists reasoning levels only for the models given, and records the effort a chat asks for', async () => {
    const plain = await startMock({ models: ['m1'] });
    try {
      const listed = await (await fetch(`${plain.url}/v1/models`)).json();
      assert.deepEqual(listed.data, [{ id: 'm1', object: 'model', owned_by: 'antseed-testbench' }], 'no levels unless asked for');
    } finally {
      await plain.stop();
    }
    const mock = await startMock({ models: ['m1', 'm2'], reasoningEfforts: { m1: ['low', 'medium', 'high'] } });
    try {
      const listed = await (await fetch(`${mock.url}/v1/models`)).json();
      assert.deepEqual(listed.data.find((entry) => entry.id === 'm1').capabilities, { reasoning_effort: ['low', 'medium', 'high'] });
      assert.equal(listed.data.find((entry) => entry.id === 'm2').capabilities, undefined);
      const post = (body) => fetch(`${mock.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal((await post({ model: 'm1', reasoning_effort: 'high', messages: [] })).status, 200);
      assert.equal((await post({ model: 'm2', messages: [] })).status, 200);
      const chats = mock.state.requests.filter((entry) => entry.path === '/v1/chat/completions');
      assert.deepEqual(chats.map((entry) => [entry.model, entry.reasoningEffort]), [['m1', 'high'], ['m2', null]]);
    } finally {
      await mock.stop();
    }
  });

  it('cuts a long write at max_tokens, making only what it sends, and ignores a marker over the maximum', async () => {
    const mock = await startMock({ models: ['m'] });
    try {
      const write = (tokens) => fetch(`${mock.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'm', stream: true, max_tokens: 100,
          tools: [{ type: 'function', function: { name: 'write', parameters: {} } }],
          messages: [{ role: 'user', content: `[long-write:${tokens}] write it` }],
        }),
      });
      const cut = parseSse(await (await write(MAX_LONG_WRITE_TOKENS)).text());
      assert.equal(cut.toolArguments.length, 400);
      assert.ok(cut.toolArguments.startsWith(`{"path":${JSON.stringify(longWriteFile(MAX_LONG_WRITE_TOKENS))},"content":"`), cut.toolArguments.slice(0, 80));
      assert.equal(cut.finishReason, 'length');

      const over = parseSse(await (await write(MAX_LONG_WRITE_TOKENS + 1)).text());
      assert.equal(over.done, true);
      assert.match(over.content, /m/);
    } finally {
      await mock.stop();
    }
  });

  it('applies configurable latency', async () => {
    const mock = await startMock({ models: ['m'], latencyMs: 150 });
    try {
      const started = Date.now();
      await fetch(`${mock.url}/v1/models`);
      assert.ok(Date.now() - started >= 140);
      mock.setLatency(0);
      const fast = Date.now();
      await fetch(`${mock.url}/v1/models`);
      assert.ok(Date.now() - fast < 140);
    } finally {
      await mock.stop();
    }
  });

  it('serves Venice video endpoints, synthetic MP4 passing createMp4Inspector, polls, FAILED, download_url, omitContentLength and cutAfterBytes', async () => {
    const mock = await startMock({ models: ['mock-venice-video'] });
    const post = (path, body) => fetch(`${mock.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      const modelsRes = await fetch(`${mock.url}/api/v1/models?type=video`);
      assert.equal(modelsRes.status, 200);
      const modelsJson = await modelsRes.json();
      assert.equal(modelsJson.data.length, 1);
      assert.equal(modelsJson.data[0].id, 'mock-venice-video');
      assert.equal(modelsJson.data[0].model_spec.constraints.model_type, 'text-to-video');
      assert.equal(modelsJson.data[0].model_spec.constraints.audio_configurable, false);

      const limitsRes = await fetch(`${mock.url}/api/v1/api_keys/rate_limits`);
      assert.equal(limitsRes.status, 200);
      const limitsJson = await limitsRes.json();
      assert.equal(limitsJson.data.accessPermitted, true);
      assert.equal(limitsJson.data.balances.USD, 100);

      // Direct delivery with pollsBeforeComplete=1 and 192 KiB synthetic MP4 (duration from request "5s" = 5000ms).
      const directBytes = 192 * 1024;
      mock.setVideo({ bytes: directBytes, pollsBeforeComplete: 1, deliveryMode: 'direct', status: 'COMPLETED', omitContentLength: false, cutAfterBytes: null });
      const created1 = await (await post('/api/v1/video/queue', { model: 'mock-venice-video', prompt: 'p', duration: '5s' })).json();
      assert.equal(created1.queue_id, 'mock-video-1');
      assert.equal(created1.download_url, undefined);

      const poll1 = await (await post('/api/v1/video/retrieve', { model: 'mock-venice-video', queue_id: created1.queue_id })).json();
      assert.deepEqual(poll1, { status: 'PROCESSING' });

      const directRes = await post('/api/v1/video/retrieve', { model: 'mock-venice-video', queue_id: created1.queue_id });
      assert.equal(directRes.status, 200);
      assert.equal(directRes.headers.get('content-type'), 'video/mp4');
      assert.equal(directRes.headers.get('content-length'), String(directBytes));
      const directBuf = Buffer.from(await directRes.arrayBuffer());
      assert.equal(directBuf.length, directBytes);
      assert.equal(directBuf.subarray(4, 8).toString('ascii'), 'ftyp');
      assert.equal(directBuf.readUInt32BE(56), directBytes - 56);
      assert.equal(directBuf.subarray(60, 64).toString('ascii'), 'mdat');
      const inspector1 = createMp4Inspector();
      inspector1.update(directBuf.subarray(0, 17));
      inspector1.update(directBuf.subarray(17));
      assert.deepEqual(inspector1.finish(), { durationMs: 5000 });
      assert.equal(createHash('sha256').update(directBuf).digest('hex'), syntheticMp4Sha256(directBytes, 5000));

      // Direct-delivery jobs are never served on /mock-video/:id.
      assert.equal((await fetch(`${mock.url}/mock-video/${created1.queue_id}`)).status, 404);

      // download_url mode + omitContentLength + 20s duration + pollsBeforeComplete=1:
      // GET /mock-video/:id must refuse until retrieve returns COMPLETED.
      const urlBytes = 96 * 1024;
      mock.setVideo({ bytes: urlBytes, pollsBeforeComplete: 1, deliveryMode: 'download_url', omitContentLength: true });
      const created2 = await (await post('/api/v1/video/queue', { model: 'mock-venice-video', prompt: 'p', duration: '20s' })).json();
      assert.equal(created2.queue_id, 'mock-video-2');
      assert.equal(created2.download_url, `${mock.url}/mock-video/mock-video-2`);
      const earlyRes1 = await fetch(created2.download_url);
      assert.equal(earlyRes1.status, 409);
      assert.equal((await earlyRes1.json()).error.code, 'video_not_ready');
      const processing2 = await (await post('/api/v1/video/retrieve', { model: 'mock-venice-video', queue_id: created2.queue_id })).json();
      assert.deepEqual(processing2, { status: 'PROCESSING' });
      const earlyRes2 = await fetch(created2.download_url);
      assert.equal(earlyRes2.status, 409);
      assert.equal((await earlyRes2.json()).error.code, 'video_not_ready');
      const completed2 = await (await post('/api/v1/video/retrieve', { model: 'mock-venice-video', queue_id: created2.queue_id })).json();
      assert.deepEqual(completed2, { status: 'COMPLETED' });
      const fileRes = await fetch(created2.download_url);
      assert.equal(fileRes.status, 200);
      assert.equal(fileRes.headers.get('content-type'), 'video/mp4');
      assert.equal(fileRes.headers.get('content-length'), null);
      const fileBuf = Buffer.from(await fileRes.arrayBuffer());
      assert.equal(fileBuf.length, urlBytes);
      const inspector2 = createMp4Inspector();
      inspector2.update(fileBuf);
      assert.deepEqual(inspector2.finish(), { durationMs: 20_000 });
      assert.equal(createHash('sha256').update(fileBuf).digest('hex'), syntheticMp4Sha256(urlBytes, 20_000));
      assert.ok(mock.state.requests.some((entry) => entry.method === 'GET' && entry.path === '/mock-video/mock-video-2' && entry.queueId === 'mock-video-2'));

      // FAILED status: retrieve reports FAILED and GET /mock-video/:id refuses to serve MP4 bytes.
      mock.setVideo({ status: 'FAILED', deliveryMode: 'download_url', omitContentLength: false });
      const failedUrlRes = await fetch(created2.download_url);
      assert.equal(failedUrlRes.status, 409);
      assert.equal((await failedUrlRes.json()).error.code, 'video_failed');
      mock.setVideo({ status: 'FAILED', deliveryMode: 'direct', omitContentLength: false });
      const failedRes = await (await post('/api/v1/video/retrieve', { model: 'mock-venice-video', queue_id: created1.queue_id })).json();
      assert.equal(failedRes.status, 'FAILED');
      assert.ok(failedRes.error);

      // Unknown queue_id returns 404.
      assert.equal((await post('/api/v1/video/retrieve', { model: 'mock-venice-video', queue_id: 'missing' })).status, 404);
      assert.equal((await fetch(`${mock.url}/mock-video/missing`)).status, 404);

      // cutAfterBytes aborts mid-stream before totalBytes.
      mock.setVideo({ status: 'COMPLETED', bytes: 256 * 1024, cutAfterBytes: 80 * 1024, omitContentLength: false });
      const cutRes = await post('/api/v1/video/retrieve', { model: 'mock-venice-video', queue_id: created1.queue_id });
      assert.equal(cutRes.status, 200);
      await assert.rejects(() => cutRes.arrayBuffer());

      // buildSyntheticMp4Header, startMock, mock.setVideo, and streamSyntheticMp4 enforce exact bounds.
      assert.throws(() => buildSyntheticMp4Header(63), /totalBytes/);
      assert.throws(() => buildSyntheticMp4Header(VIDEO_DOWNLOAD_HARD_MAX_BYTES + 1), /totalBytes/);
      assert.throws(() => buildSyntheticMp4Header(128, 0), /durationMs/);
      assert.throws(() => buildSyntheticMp4Header(128, VIDEO_MOCK_MAX_DURATION_MS + 1), /durationMs/);
      assert.throws(() => mock.setVideo({ durationMs: VIDEO_MOCK_MAX_DURATION_MS + 1 }), /durationMs/);
      await assert.rejects(() => startMock({ models: ['mock-venice-video'], video: { durationMs: VIDEO_MOCK_MAX_DURATION_MS + 1 } }), /durationMs/);
      // Largest 32-bit mvhd duration is accepted and round-trips through createMp4Inspector().
      const maxDurHeader = buildSyntheticMp4Header(64, VIDEO_MOCK_MAX_DURATION_MS);
      const maxDurInspector = createMp4Inspector();
      maxDurInspector.update(maxDurHeader);
      assert.deepEqual(maxDurInspector.finish(), { durationMs: VIDEO_MOCK_MAX_DURATION_MS });
      mock.setVideo({ durationMs: VIDEO_MOCK_MAX_DURATION_MS });
      assert.equal(mock.state.video.durationMs, VIDEO_MOCK_MAX_DURATION_MS);
      mock.setVideo({ durationMs: null });
      const dummyRes = { destroyed: false, writableEnded: false, writeHead() { throw new Error('should not write'); } };
      for (const badCut of [0, -5, 1.5]) {
        await assert.rejects(() => streamSyntheticMp4(dummyRes, { totalBytes: 128, cutAfterBytes: badCut }), /cutAfterBytes/);
      }
      const beforeUndefined = { ...mock.state.video };
      mock.setVideo({ bytes: undefined, status: undefined });
      assert.deepEqual(mock.state.video, beforeUndefined);
    } finally {
      await mock.stop();
    }
  });
});

describe('control API', () => {
  it('requires the bearer token and routes with params', async () => {
    const token = newToken();
    const server = await startControlServer({
      token,
      routes: {
        'GET /status': () => ({ hello: 'world' }),
        'POST /sellers/:id/stop': ({ params, body }) => ({ id: params.id, body }),
        'POST /sellers/:id/start': ({ params, body }) => ({ id: params.id, body }),
        'POST /sellers/:id/pricing': ({ params, body }) => ({ id: params.id, body }),
        'POST /sellers/:id/mock': ({ params, body }) => ({ id: params.id, body }),
        'POST /buyer/config': ({ body }) => ({ body }),
        'POST /fail': () => { throw Object.assign(new Error('bad input'), { statusCode: 400 }); },
      },
    });
    try {
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal((await fetch(`${server.url}/status`)).status, 401);
      assert.equal((await fetch(`${server.url}/status`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
      const client = controlClient({ url: server.url, token });
      assert.equal((await client.status()).hello, 'world');
      assert.deepEqual(await client.stopSeller('s-1'), { ok: true, id: 's-1', body: {} });
      assert.deepEqual(await client.startSeller('s-1'), { ok: true, id: 's-1', body: {} });
      assert.deepEqual(await client.startSeller('s-1', { refreshBuyer: false }), { ok: true, id: 's-1', body: { refreshBuyer: false } });
      const change = { provider: 'p', defaults: { inputUsdPerMillion: 3 } };
      assert.deepEqual(await client.setSellerPricing('s-1', change), { ok: true, id: 's-1', body: change });
      assert.deepEqual(await client.setMockVideo('s-1', { bytes: 2048, status: 'FAILED' }), { ok: true, id: 's-1', body: { video: { bytes: 2048, status: 'FAILED' } } });
      assert.deepEqual(await client.setBuyerConfig({ maxVideoDownloadBytes: 8 * 1024 * 1024 }), { ok: true, body: { maxVideoDownloadBytes: 8 * 1024 * 1024 } });
      const missing = await fetch(`${server.url}/nope`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(missing.status, 404);
      const failed = await fetch(`${server.url}/fail`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      assert.equal(failed.status, 400);
      assert.throws(() => controlClient({ url: 'http://example.com:1', token }), /owned http/);
    } finally {
      await server.stop();
    }
  });

  it('rejects concurrent /buyer/config with 409 while CLI buyer startup is in progress and recovers if launch fails', async () => {
    const token = newToken();
    const state = { buyer: null, buyerStarting: false };
    const runtime = { maxVideoDownloadBytes: 1024 * 1024, maxVideoDownloads: undefined };
    let launchEntered;
    let launchEnteredResolve;
    let releaseLaunch;
    let launchDonePromise;
    let launchError = null;
    const armLaunch = (error = null) => {
      launchError = error;
      launchEntered = new Promise((resolve) => { launchEnteredResolve = resolve; });
      launchDonePromise = new Promise((resolve) => { releaseLaunch = resolve; });
    };
    const buyerControl = createBuyerControl({
      state,
      getRuntime: () => runtime,
      launchBuyer: async () => {
        // Simulates CLI startup: snapshots limits, writes config, awaits process ready before assigning state.buyer.
        const snapshottedLimit = runtime.maxVideoDownloadBytes;
        launchEnteredResolve(snapshottedLimit);
        await launchDonePromise;
        if (launchError) throw launchError;
        state.buyer = { maxVideoDownloadBytes: snapshottedLimit };
        return 43123;
      },
      stopBuyerProcess: async () => {
        if (!state.buyer) return false;
        state.buyer = null;
        return true;
      },
    });
    const server = await startControlServer({
      token,
      routes: {
        'POST /buyer/start': async () => {
          const { started, limits } = await buyerControl.start(43123);
          return { started, ...(started ? { effectiveBuyerLimits: limits } : {}) };
        },
        'POST /buyer/stop': async () => ({ stopped: await buyerControl.stop() }),
        'POST /buyer/config': ({ body }) => buyerControl.updateConfig(body),
      },
    });
    const post = (path, body = {}) => fetch(`${server.url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      // Pause CLI buyer launch; while starting (state.buyer is still null), /buyer/config must return 409.
      armLaunch();
      const startReq = post('/buyer/start');
      assert.equal(await launchEntered, 1024 * 1024);
      assert.equal(state.buyer, null);
      assert.equal(state.buyerStarting, true);

      const concurrentPatch = await post('/buyer/config', { maxVideoDownloadBytes: 8 * 1024 * 1024 });
      assert.equal(concurrentPatch.status, 409);
      assert.equal(runtime.maxVideoDownloadBytes, 1024 * 1024, 'starting guard left runtime limits unchanged');
      assert.equal((await post('/buyer/start')).status, 409, 'duplicate start while starting returns 409');
      assert.equal((await post('/buyer/stop')).status, 409, 'stop while starting returns 409');

      releaseLaunch();
      const startRes = await startReq;
      assert.equal(startRes.status, 200);
      assert.deepEqual(await startRes.json(), {
        ok: true,
        started: true,
        effectiveBuyerLimits: { maxVideoDownloadBytes: 1024 * 1024, maxVideoDownloads: null },
      });
      assert.equal(state.buyerStarting, false);
      assert.equal(state.buyer.maxVideoDownloadBytes, 1024 * 1024);

      // Running buyer also returns 409 on config changes; stopped buyer accepts valid patches and rejects bad ones.
      assert.equal((await post('/buyer/config', { maxVideoDownloadBytes: 8 * 1024 * 1024 })).status, 409);
      assert.equal((await post('/buyer/stop')).status, 200);

      const updated = await post('/buyer/config', { maxVideoDownloadBytes: 8 * 1024 * 1024, maxVideoDownloads: 2 });
      assert.equal(updated.status, 200);
      assert.deepEqual(await updated.json(), { ok: true, maxVideoDownloadBytes: 8 * 1024 * 1024, maxVideoDownloads: 2 });

      const reset = await post('/buyer/config', { maxVideoDownloadBytes: null });
      assert.equal(reset.status, 200);
      assert.deepEqual(await reset.json(), { ok: true, maxVideoDownloadBytes: null, maxVideoDownloads: 2 });

      assert.equal((await post('/buyer/config', { maxVideoDownloadBytes: 0 })).status, 400);
      assert.equal((await post('/buyer/config', { maxVideoDownloadBytes: VIDEO_DOWNLOAD_HARD_MAX_BYTES + 1 })).status, 400);
      assert.equal((await post('/buyer/config', { maxVideoDownloads: 0 })).status, 400);
      assert.equal((await post('/buyer/config', { unknown: 1 })).status, 400);

      // If CLI launch fails, finally clears buyerStarting so config updates work again.
      armLaunch(new Error('cli launch failed'));
      const failingStart = post('/buyer/start');
      await launchEntered;
      assert.equal((await post('/buyer/config', { maxVideoDownloadBytes: 2 * 1024 * 1024 })).status, 409);
      releaseLaunch();
      assert.equal((await failingStart).status, 500);
      assert.equal(state.buyerStarting, false);
      assert.equal(state.buyer, null);
      assert.equal((await post('/buyer/config', { maxVideoDownloadBytes: 2 * 1024 * 1024 })).status, 200);
      // Restarting after the config change reports the newly applied limits.
      armLaunch();
      const restartReq = post('/buyer/start');
      assert.equal(await launchEntered, 2 * 1024 * 1024);
      releaseLaunch();
      assert.deepEqual(await (await restartReq).json(), {
        ok: true,
        started: true,
        effectiveBuyerLimits: { maxVideoDownloadBytes: 2 * 1024 * 1024, maxVideoDownloads: 2 },
      });
    } finally {
      await server.stop();
    }
  });

  it('closeBuyerChannels keeps one-off reserves in the seller-scoped close check without sending cooperative close for one-off channels', async () => {
    const sellers = [
      { id: 's1', peerId: '1'.repeat(40) },
      { id: 's2', peerId: '2'.repeat(40) },
    ];
    const chainChannels = {
      '0xsession1': { status: 1, deposit: '300000' },
      '0xoneoff1': { status: 1, deposit: '500000' },
      '0xsession2': { status: 1, deposit: '1000000' },
    };
    const closedRequests = [];
    const activeChannels = [
      { channelId: '0xsession1', peerId: sellers[0].peerId, channelKind: 'paid' },
      { channelId: '0xoneoff1', peerId: sellers[0].peerId, channelKind: 'one_off' },
      { channelId: '0xsession2', peerId: sellers[1].peerId, channelKind: 'paid' },
    ];
    const buyer = {
      getActiveBuyerChannels: async () => activeChannels,
      requestChannelClose: async (peerId) => {
        closedRequests.push(peerId);
        // Session channel closes immediately; one-off channel remains active on-chain.
        chainChannels['0xsession1'].status = 2;
        return { status: 'closed' };
      },
    };
    const reader = {
      channelState: async (id) => chainChannels[id],
      buyerBalance: async () => {
        const reserved = Object.values(chainChannels)
          .filter((ch) => ch.status === 1)
          .reduce((sum, ch) => sum + BigInt(ch.deposit), 0n);
        return { available: 10_000_000n - reserved, reserved };
      },
    };
    const fastWaitFor = async (check, label) => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const value = await check();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    // Session closes, but s1's one-off reserve is still active on-chain -> scoped close must NOT report success.
    await assert.rejects(
      () => closeBuyerChannels({
        sellerIds: ['s1'],
        sellers,
        buyer,
        isSellerOnline: () => true,
        reader,
        buyerAddress: '0xbuyer',
        scoped: true,
        waitFor: fastWaitFor,
      }),
      /Timed out waiting for the selected channels to close and release their reserves/,
    );
    assert.deepEqual(closedRequests, [sellers[0].peerId]);

    // Once s1's one-off channel also closes on-chain, scoped close succeeds even while s2's session remains active.
    chainChannels['0xoneoff1'].status = 2;
    const done = await closeBuyerChannels({
      sellerIds: ['s1'],
      sellers,
      buyer,
      isSellerOnline: () => true,
      reader,
      buyerAddress: '0xbuyer',
      scoped: true,
      waitFor: fastWaitFor,
    });
    assert.equal(done.results.s1, 'closed');
    assert.equal(done.buyer.reservedMicroUsdc, '1000000');

    // A seller with only a retired (already closed on-chain) one-off row does not call requestChannelClose and passes.
    chainChannels['0xsession2'].status = 2;
    closedRequests.length = 0;
    const retiredOnly = await closeBuyerChannels({
      sellerIds: ['s1'],
      sellers,
      buyer: {
        getActiveBuyerChannels: async () => [{ channelId: '0xoneoff1', peerId: sellers[0].peerId, channelKind: 'one_off' }],
        requestChannelClose: async () => { throw new Error('must not cooperatively close one_off channels'); },
      },
      isSellerOnline: () => true,
      reader,
      buyerAddress: '0xbuyer',
      scoped: true,
      waitFor: fastWaitFor,
    });
    assert.equal(retiredOnly.results.s1, 'no-channel');
  });
});

describe('scenario api', () => {
  const manifest = {
    proxyUrl: 'http://127.0.0.1:9', rpcUrl: 'http://127.0.0.1:9', buyer: { address: '0x0' },
    sellers: [{ id: 's', peerId: 'a'.repeat(40), address: '0x1', models: ['m'] }],
    topology: { sellers: [{ id: 's', providers: { p: { plugin: 'openai', defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { m: {}, pricey: { pricing: { inputUsdPerMillion: 100, outputUsdPerMillion: 200 } } } } } }] },
  };
  const chain = { depositsContractAddress: '0x' + '1'.repeat(40), usdcContractAddress: '0x' + '2'.repeat(40), channelsContractAddress: '0x' + '3'.repeat(40) };

  it('records checks, known issues and mock pricing', async () => {
    const tb = createTestbenchApi({ manifest, control: {}, eventsPath: '/dev/null', chain });
    try {
      tb.check('ok', true);
      assert.throws(() => tb.check('bad', false, { x: 1 }), /bad/);
      tb.knownIssue('tracked', false, { a: 1 }, 'bug-123');
      assert.equal(tb.mockCostPerChat('s', 'm'), 18n);
      assert.equal(tb.mockCostPerChat('s', 'pricey'), 2600n);
      const summary = tb.summary();
      assert.deepEqual(summary.checks.map((entry) => [entry.name, entry.ok]), [['ok', true], ['bad', false]]);
      assert.deepEqual(summary.knownIssues, [{ name: 'tracked', ok: false, issue: 'bug-123', detail: { a: 1 } }]);
    } finally {
      await tb.dispose();
    }
  });

  it('starts a seller with or without a buyer refresh, and reprices a stopped one', async () => {
    const calls = [];
    const control = {
      startSeller: async (id, options) => { calls.push(['start', id, options]); return { started: true }; },
      setSellerPricing: async (id, change) => { calls.push(['pricing', id, change]); return { pricing: {} }; },
      setMockVideo: async (id, video) => { calls.push(['mockVideo', id, video]); return { video }; },
      setBuyerConfig: async (patch) => { calls.push(['buyerConfig', patch]); return patch; },
    };
    const tb = createTestbenchApi({ manifest, control, eventsPath: '/dev/null', chain });
    try {
      await tb.startSeller('s');
      await tb.startSeller('s', { refreshBuyer: false });
      await tb.setSellerPricing('s', { provider: 'p', defaults: { inputUsdPerMillion: 3 } });
      await tb.setMockVideo('s', { bytes: 4096, status: 'COMPLETED' });
      await tb.setBuyerConfig({ maxVideoDownloadBytes: 8 * 1024 * 1024 });
      assert.deepEqual(calls, [
        ['start', 's', {}],
        ['start', 's', { refreshBuyer: false }],
        ['pricing', 's', { provider: 'p', defaults: { inputUsdPerMillion: 3 } }],
        ['mockVideo', 's', { bytes: 4096, status: 'COMPLETED' }],
        ['buyerConfig', { maxVideoDownloadBytes: 8 * 1024 * 1024 }],
      ]);
    } finally {
      await tb.dispose();
    }
  });

  it('requestRaw handles JSON, binary MP4 streaming, mid-stream cuts, and oneOffChannels filters by channelKind', async () => {
    const mp4Bytes = 128 * 1024;
    const mp4Header = buildSyntheticMp4Header(mp4Bytes, 5000);
    const server = createServer((req, res) => {
      if (req.url === '/_antseed/channels?all=1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          channels: [
            { channelId: '0x1', peerId: 'a'.repeat(40), channelKind: 'paid', status: 'active' },
            { channelId: '0x2', peerId: 'a'.repeat(40), channelKind: 'one_off', status: 'settled' },
            { channelId: '0x3', peerId: 'a'.repeat(40), channelKind: 'one_off', status: 'active' },
          ],
        }));
        return;
      }
      if (req.url === '/json') {
        res.writeHead(413, { 'content-type': 'application/json', 'x-antseed-video-job-retired': '1' });
        res.end(JSON.stringify({ error: { code: 'video_too_large' }, retryable: false }));
        return;
      }
      if (req.url === '/mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mp4Bytes) });
        res.write(mp4Header);
        res.end(Buffer.alloc(mp4Bytes - mp4Header.length, 0x07));
        return;
      }
      if (req.url === '/cut') {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.write(mp4Header);
        res.write(Buffer.alloc(32 * 1024, 0x07), () => {
          setTimeout(() => res.socket?.destroy(), 30);
        });
        return;
      }
      if (req.url === '/head' && req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mp4Bytes) });
        res.end();
        return;
      }
      if (req.url === '/echo-ct') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ contentType: req.headers['content-type'] ?? null }));
        return;
      }
      if (req.url === '/bom-json') {
        const raw = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"ok":true}', 'utf8')]);
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(raw.length) });
        res.end(raw);
        return;
      }
      if (req.url === '/mislabeled-huge-json') {
        const total = RAW_TEXT_CAPTURE_LIMIT + 64 * 1024;
        const hugeHeader = buildSyntheticMp4Header(total, 7000);
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(total) });
        res.write(hugeHeader);
        res.end(Buffer.alloc(total - hugeHeader.length, 0x07));
        return;
      }
      if (req.url === '/exact-limit-json') {
        const prefix = '{"pad":"';
        const suffix = '"}';
        const payload = `${prefix}${'a'.repeat(RAW_TEXT_CAPTURE_LIMIT - prefix.length - suffix.length)}${suffix}`;
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
        res.end(payload);
        return;
      }
      if (req.url === '/short-bin') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from('hello world!'));
        return;
      }
      if (req.url === '/empty-bin') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end();
        return;
      }
      if (req.url === '/truncated-json') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
        res.write('{"partial":');
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const proxyUrl = `http://127.0.0.1:${server.address().port}`;
    const tb = createTestbenchApi({ manifest: { ...manifest, proxyUrl }, control: {}, eventsPath: '/dev/null', chain });
    try {
      const oneOffs = await tb.oneOffChannels('s');
      assert.deepEqual(oneOffs.map((c) => c.channelId), ['0x2', '0x3']);

      const jsonRes = await tb.requestRaw('/json', { method: 'POST', body: { queue_id: 'q' } });
      assert.equal(jsonRes.status, 413);
      assert.equal(jsonRes.headers['x-antseed-video-job-retired'], '1');
      assert.deepEqual(jsonRes.json, { error: { code: 'video_too_large' }, retryable: false });
      assert.equal(jsonRes.interrupted, false);
      assert.equal(jsonRes.error, null);

      const mp4Res = await tb.requestRaw('/mp4');
      assert.equal(mp4Res.status, 200);
      assert.equal(mp4Res.bytes, mp4Bytes);
      assert.equal(mp4Res.head.length, 64);
      assert.equal(mp4Res.head.subarray(4, 8).toString('ascii'), 'ftyp');
      assert.equal(mp4Res.head.equals(mp4Header), true);
      assert.equal(mp4Res.sha256, syntheticMp4Sha256(mp4Bytes, 5000));
      assert.equal(mp4Res.json, null);
      assert.equal(mp4Res.text, null);
      assert.equal(mp4Res.interrupted, false);
      assert.equal(mp4Res.error, null);

      // inspectMp4Download validates the full 64-byte header (including mvhd duration) and payload digest.
      assert.equal(inspectMp4Download(mp4Res, mp4Bytes, 5000).ok, true);
      assert.equal(inspectMp4Download(mp4Res, mp4Bytes, 20_000).ok, false);
      const badHeader = Buffer.from(mp4Res.head);
      badHeader.writeUInt32BE(9999, 52);
      const corruptedMvhd = inspectMp4Download({ ...mp4Res, head: badHeader }, mp4Bytes, 5000);
      assert.equal(corruptedMvhd.ok, false);
      assert.equal(corruptedMvhd.detail.headerMatches, false);
      assert.equal(corruptedMvhd.detail.mvhdDurationMs, 9999);
      const corruptedPayload = inspectMp4Download({ ...mp4Res, sha256: '0'.repeat(64) }, mp4Bytes, 5000);
      assert.equal(corruptedPayload.ok, false);
      assert.equal(corruptedPayload.detail.headerMatches, true);
      assert.equal(corruptedPayload.detail.sha256Matches, false);

      const cutRes = await tb.requestRaw('/cut');
      assert.equal(cutRes.status, 200);
      assert.equal(cutRes.interrupted, true);
      assert.ok(cutRes.error);
      assert.ok(cutRes.bytes > 0 && cutRes.bytes < mp4Bytes, `expected partial bytes, got ${cutRes.bytes}`);
      assert.equal(cutRes.head.subarray(4, 8).toString('ascii'), 'ftyp');

      // HEAD responses with Content-Length > 0 must not be flagged as truncated.
      const headRes = await tb.requestRaw('/head', { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.bytes, 0);
      assert.equal(headRes.head.length, 0);
      assert.equal(headRes.interrupted, false);
      assert.equal(headRes.error, null);

      // Short and empty binary responses return only the received bytes in head.
      const shortRes = await tb.requestRaw('/short-bin');
      assert.equal(shortRes.bytes, 12);
      assert.equal(shortRes.head.length, 12);
      assert.equal(shortRes.head.toString('utf8'), 'hello world!');
      const emptyRes = await tb.requestRaw('/empty-bin');
      assert.equal(emptyRes.bytes, 0);
      assert.equal(emptyRes.head.length, 0);

      // UTF-8 BOM JSON preserves raw byte count and BOM prefix while decoding/parsing cleanly.
      const bomRes = await tb.requestRaw('/bom-json');
      assert.equal(bomRes.bytes, 14);
      assert.deepEqual([...bomRes.head.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
      assert.equal(bomRes.head.length, 14);
      assert.equal(bomRes.text, '{"ok":true}');
      assert.deepEqual(bomRes.json, { ok: true });

      // Oversized body mislabeled as JSON streams in bounded memory, skips JSON.parse, and reports raw bytes/head/digest.
      const hugeTotal = RAW_TEXT_CAPTURE_LIMIT + 64 * 1024;
      const hugeRes = await tb.requestRaw('/mislabeled-huge-json');
      assert.equal(hugeRes.status, 200);
      assert.equal(hugeRes.interrupted, false);
      assert.equal(hugeRes.bytes, hugeTotal);
      assert.equal(hugeRes.head.equals(buildSyntheticMp4Header(hugeTotal, 7000)), true);
      assert.equal(hugeRes.sha256, syntheticMp4Sha256(hugeTotal, 7000));
      assert.equal(hugeRes.json, null);
      assert.equal(typeof hugeRes.text, 'string');
      assert.ok(hugeRes.text.length <= RAW_TEXT_CAPTURE_LIMIT);

      // Textual body fitting exactly within RAW_TEXT_CAPTURE_LIMIT parses JSON normally.
      const exactRes = await tb.requestRaw('/exact-limit-json');
      assert.equal(exactRes.bytes, RAW_TEXT_CAPTURE_LIMIT);
      assert.equal(exactRes.json?.pad.length, RAW_TEXT_CAPTURE_LIMIT - '{"pad":""}'.length);

      // Truncated textual body is flagged interrupted and not parsed as JSON.
      const truncRes = await tb.requestRaw('/truncated-json');
      assert.equal(truncRes.interrupted, true);
      assert.equal(truncRes.json, null);

      // Mixed-case Content-Type is preserved without duplicate JSON default, and Uint8Array bodies omit JSON default.
      const mixedCt = await tb.requestRaw('/echo-ct', { method: 'POST', headers: { 'Content-Type': 'application/vnd.custom+json' }, body: '{}' });
      assert.equal(mixedCt.json.contentType, 'application/vnd.custom+json');
      const rawBin = await tb.requestRaw('/echo-ct', { method: 'POST', body: new Uint8Array([1, 2, 3]) });
      assert.equal(rawBin.json.contentType, null);
    } finally {
      await tb.dispose();
      server.closeAllConnections();
      server.close();
    }
  });

  it('known issues fail the run under --strict', async () => {
    const tb = createTestbenchApi({ manifest, control: {}, eventsPath: '/dev/null', chain, strict: true });
    try {
      assert.throws(() => tb.knownIssue('tracked', false, {}, 'bug-123'), /known issue: bug-123/);
      assert.doesNotThrow(() => tb.knownIssue('fixed', true, {}, 'bug-123'));
    } finally {
      await tb.dispose();
    }
  });

  it('refuses a non-loopback proxy', () => {
    assert.throws(() => createTestbenchApi({ manifest: { ...manifest, proxyUrl: 'http://10.0.0.1:1' }, control: {}, eventsPath: '/dev/null', chain }), /owned http/);
  });

  it('parses SSE text', () => {
    const text = 'data: {"choices":[{"delta":{"content":"he"}}]}\n\ndata: {"choices":[{"delta":{"content":"llo"}}]}\n\ndata: {"choices":[],"usage":{"total_tokens":3}}\n\ndata: [DONE]\n\n';
    assert.deepEqual(parseSse(text), { content: 'hello', toolArguments: '', finishReason: null, usage: { total_tokens: 3 }, done: true });
  });
});
