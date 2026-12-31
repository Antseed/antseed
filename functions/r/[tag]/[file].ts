// Cloudflare Pages Functions for antseed.com. The Pages project builds from the repo root, and Pages looks for Functions only in
// `functions/` there, so the route lives here and the code in apps/website (typechecked and tested with the site).
export {onRequest} from '../../../apps/website/src/lib/skillFetchFunction.ts';
