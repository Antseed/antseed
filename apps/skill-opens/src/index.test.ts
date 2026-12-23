import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import worker, {clientClass, type Env} from './index';

const CODE = 'rheed';
const SKILL = '---\nname: join-buyer\n---\nBytes: é ✓\r\n';
const CLAUDE = 'Claude-User (claude-code/2.1.0; +https://support.anthropic.com/)';

const passThroughOnException = vi.fn();
const ctx = {passThroughOnException, waitUntil: vi.fn()} as unknown as ExecutionContext;
const writeDataPoint = vi.fn();
const env = {OPENS: {writeDataPoint}} as unknown as Env;
let origin: Response;
const originFetch = vi.fn(async (_request: Request) => origin);

const open = (path: string, init: RequestInit = {}, to: Env = env) =>
  worker.fetch(new Request(`https://antseed.com${path}`, {headers: {'user-agent': CLAUDE}, ...init}), to, ctx);

beforeEach(() => {
  origin = new Response(SKILL, {headers: {'content-type': 'text/markdown; charset=utf-8', etag: '"abc"'}});
  vi.stubGlobal('fetch', originFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('skill opens', () => {
  it('returns the site\'s own response untouched, with or without a code', async () => {
    for (const path of ['/skill.md', `/skill.md?r=${CODE}`]) {
      origin = new Response(SKILL, {headers: {etag: '"abc"'}});
      const response = await open(path);
      expect(response).toBe(origin);
      expect(await response.text()).toBe(SKILL);
    }
  });

  it('asks the site for what the client asked for, uncompressed', async () => {
    await open(`/skill.md?r=${CODE}`, {headers: {'if-none-match': '"abc"', 'accept-encoding': 'br, gzip'}});
    expect(originFetch).toHaveBeenCalledOnce();
    const asked = originFetch.mock.calls[0]![0];
    expect(asked.url).toBe(`https://antseed.com/skill.md?r=${CODE}`);
    expect(asked.method).toBe('GET');
    expect(Object.fromEntries(asked.headers)).toEqual({'if-none-match': '"abc"', 'accept-encoding': 'identity'});
  });

  it('stores the code and the client class, and nothing else about the request', async () => {
    await open(`/skill.md?r=${CODE}&email=user@example.com`, {
      headers: {'user-agent': CLAUDE, 'cf-connecting-ip': '192.0.2.1', cookie: 'id=1', referer: 'https://example.com/'},
    });
    expect(writeDataPoint.mock.calls).toEqual([[{indexes: [CODE], blobs: ['agent']}]]);
  });

  it('counts nothing without a well-formed code', async () => {
    for (const query of ['', '?r=', '?r=abc', '?r=abcdefg', `?r=${CODE.toUpperCase()}`, '?r=abcd0', '?r=%3Cb%3E', `?x=${CODE}`]) {
      expect((await open(`/skill.md${query}`)).status).toBe(200);
    }
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it('counts GETs of the skill that were served, a 304 included', async () => {
    await open(`/skill.md?r=${CODE}`, {method: 'HEAD'});
    await open(`/skill.mdx?r=${CODE}`);
    origin = new Response('missing', {status: 404});
    await open(`/skill.md?r=${CODE}`);
    expect(writeDataPoint).not.toHaveBeenCalled();
    origin = new Response(null, {status: 304});
    await open(`/skill.md?r=${CODE}`);
    expect(writeDataPoint).toHaveBeenCalledOnce();
  });

  it('serves the skill when counting fails or is not set up', async () => {
    writeDataPoint.mockImplementationOnce(() => { throw new Error('dataset down'); });
    expect(await (await open(`/skill.md?r=${CODE}`)).text()).toBe(SKILL);
    origin = new Response(SKILL);
    expect(await (await open(`/skill.md?r=${CODE}`, {}, {} as Env)).text()).toBe(SKILL);
  });

  it('hands the request back to the site if the Worker itself throws', async () => {
    await open('/skill.md');
    expect(passThroughOnException).toHaveBeenCalledOnce();
  });
});

describe('clientClass', () => {
  it.each([
    [CLAUDE, undefined, 'agent'],
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot', 'AI Assistant', 'agent'],
    ['curl/8.7.1', undefined, 'agent'],
    ['node', undefined, 'agent'],
    ['python-httpx/0.27.0', undefined, 'agent'],
    ['Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.22621', undefined, 'agent'],
    ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Search Engine Crawler', 'bot'],
    ['Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)', undefined, 'bot'],
    ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', undefined, 'bot'],
    ['ExampleFetcher/1.0', 'Page Preview', 'bot'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', undefined, 'browser'],
    ['ExampleFetcher/1.0', undefined, 'unknown'],
    ['', undefined, 'unknown'],
  ])('%s (%s) is %s', (userAgent, category, expected) => {
    expect(clientClass(userAgent, category)).toBe(expected);
  });
});
