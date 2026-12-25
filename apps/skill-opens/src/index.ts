/**
 * Counts how often the setup skill is opened from each ad. The Worker sits on antseed.com/skill.md, returns the site's own response
 * untouched, and for a link with an ad code (`?r=<code>`, apps/website/src/lib/adCode.ts) stores the code and a coarse client class.
 * Counting must never get in the way of the skill: any failure here serves it as if the Worker weren't there.
 */
import {AD_CODE} from './adCode';

export interface Env {
  OPENS: AnalyticsEngineDataset;
}

export type ClientClass = 'agent' | 'browser' | 'bot' | 'unknown';

/** What coding agents fetch with: their own user agents, the assistants fetching for a user, and the command-line tools and HTTP libraries they run. */
const AGENT = /claude-user|claude-code|claude-cli|chatgpt-user|codex|cursor|copilot|gemini-cli|opencode|curl|wget|powershell|httpie|axios|undici|\bnode\b|\bbun\b|\bdeno\b|python|aiohttp|go-http-client/i;
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit/i;

/** `botCategory`: Cloudflare's verified-bot category, when it gives one. Agents come first, since some name a "/bot" page in their user agent. */
export function clientClass(userAgent: string, botCategory?: string): ClientClass {
  if (AGENT.test(userAgent) || botCategory === 'AI Assistant') return 'agent';
  if (BOT.test(userAgent) || botCategory) return 'bot';
  return userAgent.startsWith('Mozilla/') ? 'browser' : 'unknown';
}

function countOpen(request: Request, response: Response, env: Env): void {
  if (request.method !== 'GET' || !(response.ok || response.status === 304)) return;
  const {pathname, searchParams} = new URL(request.url);
  const code = searchParams.get('r');
  if (pathname !== '/skill.md' || !code || !AD_CODE.test(code)) return;
  const client = clientClass(request.headers.get('user-agent') ?? '', request.cf?.verifiedBotCategory as string | undefined);
  // The whole record: Analytics Engine adds only the time. Never add anything that could tell visitors apart (IP, cookies, user agent).
  env.OPENS.writeDataPoint({indexes: [code], blobs: [client]});
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    ctx.passThroughOnException();
    // A Worker sees "br, gzip" whatever the client accepts, and the site's compressed answer passed on as is could reach a client that
    // can't read it (curl without --compressed). Asked for plain bytes, Cloudflare compresses them for the clients that can.
    const plain = new Request(request);
    plain.headers.set('accept-encoding', 'identity');
    const response = await fetch(plain);
    try {
      countOpen(request, response, env);
    } catch {
      // an uncounted open, never a missing skill
    }
    return response;
  },
};
