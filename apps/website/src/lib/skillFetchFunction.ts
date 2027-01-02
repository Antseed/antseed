import {skillFetchEvent, type Ga4Env} from './skillFetchEvent.ts';

/** The parts of a Cloudflare Pages Function's context this one uses. */
type Context = {
  request: Request;
  params: {tag?: string | string[]; file?: string | string[]};
  env: Ga4Env & {ASSETS: {fetch(input: Request | string): Promise<Response>}};
  next(): Promise<Response>;
  waitUntil(promise: Promise<unknown>): void;
};

/** /r/<tag>/skill.md: the setup skill under an ad's tag (the homepage copies it, see agentPrompt.ts). Serves /skill.md itself and
 *  counts the fetch in GA4 after the answer, so the agent never waits on it. Any other path under /r/ goes on as usual.
 *  The route is the repo root's functions/r/[tag]/[file].ts, which re-exports this. */
export async function onRequest({request, params, env, next, waitUntil}: Context): Promise<Response> {
  if (params.file !== 'skill.md' || typeof params.tag !== 'string') return next();
  const skill = await env.ASSETS.fetch(new URL('/skill.md', request.url).toString());
  if (request.method === 'GET' && skill.ok) {
    const event = skillFetchEvent(params.tag, env, crypto.randomUUID(), request.headers.get('user-agent'));
    if (event) waitUntil(fetch(event.url, {method: 'POST', body: event.body}).catch(() => undefined));
  }
  return skill;
}
