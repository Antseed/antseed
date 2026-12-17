/**
 * POST /claim: a new gateway's wallet says which campaign code it came from.
 *
 * `antseed gateway campaign --confirm` sends it, once, after the user agreed
 * (apps/cli/src/campaign/claim.ts; the code pattern and the signed message
 * must match that file). The wallet signs the claim, so nobody can credit a
 * wallet that is not theirs. A valid claim becomes one `campaign_claim` event
 * in the GA4 property the downloads use, with the code, the wallet address and
 * the CLI version. Nothing is kept here: a wallet that claims twice is two
 * events, and scripts/campaign-report.mjs counts the first.
 *
 * This code forwards and logs no IP or user agent, and logs no wallet
 * (Cloudflare's own request logs are separate, see README).
 */
import {verifyUtf8} from '@antseed/protocol/signing';
import {GA4_ENDPOINT} from './events';

export const CAMPAIGN_CODE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WALLET_RE = /^0x[0-9a-f]{40}$/;
const SIGNATURE_RE = /^[0-9a-f]{130}$/;
const CLI_VERSION_RE = /^[0-9A-Za-z.+-]{1,32}$/;
const MAX_BODY_BYTES = 1024;

/** The text the wallet signs. */
export function claimMessage(code: string, wallet: string): string {
  return `antseed-campaign-claim-v1|${code}|${wallet}`;
}

interface Claim {
  code: string;
  wallet: string;
  signature: string;
  cliVersion: string | null;
}

function parseClaim(raw: string): Claim | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object') return null;
  const {code, wallet, signature, cliVersion} = body as Record<string, unknown>;
  if (typeof code !== 'string' || !CAMPAIGN_CODE_RE.test(code)) return null;
  if (typeof wallet !== 'string' || !WALLET_RE.test(wallet)) return null;
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return null;
  return {
    code,
    wallet,
    signature,
    cliVersion: typeof cliVersion === 'string' && CLI_VERSION_RE.test(cliVersion) ? cliVersion : null,
  };
}

function reply(status: number, body: Record<string, string>): Response {
  return Response.json(body, {status, headers: {'cache-control': 'no-store'}});
}

/** GA4 answers 2xx for any event it receives, well-formed or not, so true means received. */
async function sendToGa(claim: Claim, measurementId: string, apiSecret: string): Promise<boolean> {
  const query = new URLSearchParams({measurement_id: measurementId, api_secret: apiSecret});
  const params = {campaign_code: claim.code, wallet: claim.wallet, ...(claim.cliVersion ? {cli_version: claim.cliVersion} : {})};
  try {
    const response = await fetch(`${GA4_ENDPOINT}?${query}`, {
      method: 'POST',
      // The wallet as client id makes GA count a wallet once as a user.
      body: JSON.stringify({client_id: claim.wallet, events: [{name: 'campaign_claim', params}]}),
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** The body as text, or null once it is over the limit: it is never read whole first. */
async function readBody(request: Request): Promise<string | null> {
  const reader = (request.body as ReadableStream<Uint8Array> | null)?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const {done, value} = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, {stream: true});
  }
}

export async function handleClaim(request: Request, ga: {measurementId?: string; apiSecret?: string}): Promise<Response> {
  const raw = await readBody(request);
  if (raw === null) return reply(413, {error: 'too_large'});
  const claim = parseClaim(raw);
  if (!claim) return reply(400, {error: 'invalid_claim'});
  if (!verifyUtf8(claim.wallet.slice(2), claimMessage(claim.code, claim.wallet), claim.signature)) {
    return reply(401, {error: 'bad_signature'});
  }
  // Answer 503 rather than lose the claim: the CLI then keeps it to send again.
  const sent = ga.measurementId && ga.apiSecret ? await sendToGa(claim, ga.measurementId, ga.apiSecret) : false;
  console.log(JSON.stringify({event: 'campaign_claim', campaign_code: claim.code, sent: sent ? 1 : 0}));
  return sent ? reply(200, {status: 'recorded'}) : reply(503, {error: 'unavailable'});
}
