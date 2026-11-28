/**
 * Lighthouse CI for the PUBLIC pages (landing, pricing, docs, demo), run
 * against the production build:
 *
 *     npm run build -w @x1991/parity-web && npm run perf:public -w @x1991/parity-web
 *
 * These pages are static and must stay that way. The budgets below are the
 * contract; see apps/web/PERFORMANCE.md for what each protects and how to read a
 * failure. The authenticated workspace has its own benchmark (perf:workspace).
 *
 * Three runs per page, asserting on the median, so one noisy run on a shared
 * CI machine does not fail the build. Reports are written to .lighthouseci/
 * and are never uploaded to a public service.
 */
const PORT = 3210;
const page = (path) => `http://localhost:${PORT}${path}`;

module.exports = {
  ci: {
    collect: {
      startServerCommand: `npx next start --port ${PORT}`,
      startServerReadyPattern: 'Ready',
      startServerReadyTimeout: 60000,
      numberOfRuns: 3,
      url: [page('/'), page('/pricing'), page('/docs'), page('/docs/quickstart'), page('/demo')],
      settings: {
        // Lighthouse defaults: emulated mid-range phone, slow 4G, 4× CPU slowdown.
        chromeFlags: '--headless=new --no-sandbox',
        onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
      },
    },
    assert: {
      assertions: {
        // Deterministic categories: nothing less than a perfect score.
        'categories:accessibility': ['error', { minScore: 1 }],
        'categories:best-practices': ['error', { minScore: 1 }],
        'categories:seo': ['error', { minScore: 1 }],
        // The target is 100. Timing varies a little between machines, so the
        // build fails below 95 and warns below 100.
        'categories:performance': ['error', { minScore: 0.95 }],
        'first-contentful-paint': ['warn', { maxNumericValue: 1500 }],
        'largest-contentful-paint': ['error', { maxNumericValue: 2000 }],
        'total-blocking-time': ['error', { maxNumericValue: 150 }],
        'cumulative-layout-shift': ['error', { maxNumericValue: 0.02 }],
        // Weight budgets (transfer size, bytes). Measured today: 160 KB of script
        // on most pages (the framework is about 110 KB of that), 202 KB on the
        // landing page once its embedded diff viewer has lazy-loaded; 138 KB of
        // fonts; 345–430 KB in total. A public page that needs more than this has
        // pulled in something that belongs to the workspace.
        'resource-summary:script:size': ['error', { maxNumericValue: 220 * 1024 }],
        'resource-summary:third-party:count': ['error', { maxNumericValue: 0 }],
        'total-byte-weight': ['error', { maxNumericValue: 470 * 1024 }],
      },
    },
    upload: { target: 'filesystem', outputDir: '.lighthouseci' },
  },
};
