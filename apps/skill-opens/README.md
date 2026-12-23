# @antseed/skill-opens

Cloudflare Worker in front of `https://antseed.com/skill.md`. It counts how often the setup skill is opened from each paid ad, and returns
the site's own response untouched.

A visitor who lands from a paid ad copies a prompt whose link ends in that ad's code (`/skill.md?r=<code>`). The code is a hash of the
ad's `utm_content` (`apps/website/src/lib/adCode.ts`), the same for everyone who clicks that ad. `node apps/website/scripts/ad-codes.mts`
prints the codes of a list of ads and fails if two share one.

## What is stored

One Analytics Engine row for each served GET with a well-formed code: the code (`index1`), the time, and a client class (`blob1`): `agent` (a
coding agent, or a command-line tool or HTTP library one would use), `browser`, `bot` or `unknown`. No IP address, cookie or user agent.
Workers Logs stay off, because their invocation logs keep request headers. Rows are kept for three months.

These are **opens**, not installs or people. An agent that fetches the skill twice counts twice, and a prompt passed on to a colleague
counts for the ad it came from. An agent whose vendor answers from its own cache isn't counted. Anyone can type a made-up code, so read only
the codes of your own ads.

## It must never break the skill

`src/index.ts` hands the request back to the site if it throws, and ignores a failed count. Set the route's request limit failure mode to
**Fail open** in the dashboard too, so the skill is still served if the account runs out of Worker requests. To turn the Worker off, delete
its route: the site needs no change.

## Deploy

By hand, like `apps/download-proxy`, on the Cloudflare account that holds the `antseed.com` zone, with Analytics Engine enabled:

```bash
curl -s https://antseed.com/skill.md | shasum -a 256     # before
pnpm --filter @antseed/skill-opens run deploy
curl -s https://antseed.com/skill.md | shasum -a 256     # after: the same
curl -s 'https://antseed.com/skill.md?r=22222' | shasum -a 256
```

Pages refuses to add a custom domain that already has a Worker route, so remove the route first if the site's domain is ever re-added.

## Read the counts

With an API token that has **Account Analytics: Read**:

```bash
curl "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" -H "Authorization: Bearer $API_TOKEN" --data "
  SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, index1 AS code, blob1 AS client, SUM(_sample_interval) AS opens
  FROM antseed_skill_opens WHERE timestamp > NOW() - INTERVAL '30' DAY
  GROUP BY day, code, client ORDER BY day, opens DESC"
```
