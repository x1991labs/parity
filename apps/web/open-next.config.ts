// OpenNext adapter configuration for the Cloudflare Workers target.
// Build: `npm run cf:build`   Preview locally in workerd: `npm run cf:preview`
//
// Prerendered pages (landing, pricing, docs, demo) are stored as Workers static
// assets at build time and served from there, with cache interception: a public
// page is answered without starting the Next.js server at all. Nothing in the
// app revalidates (API responses are `no-store`, pages are static or rendered
// per request), which is the condition for this cache. If static regeneration
// is ever introduced, switch to the R2 or KV incremental cache
// (https://opennext.js.org/cloudflare/caching).
import { defineCloudflareConfig } from '@opennextjs/cloudflare';
import staticAssetsIncrementalCache from '@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache';

export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
