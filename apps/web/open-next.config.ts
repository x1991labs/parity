// OpenNext adapter configuration for the Cloudflare Workers target.
// Build: `npm run cf:build`   Preview locally in workerd: `npm run cf:preview`
//
// No incremental cache is configured: the app's API responses are all
// `no-store` and pages are rendered per request. Add an R2 / KV incremental
// cache here (see https://opennext.js.org/cloudflare/caching) if static
// regeneration is introduced later.
import { defineCloudflareConfig } from '@opennextjs/cloudflare';

export default defineCloudflareConfig({});
