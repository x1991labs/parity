# Performance

Performance is a product requirement at x1991 Labs, not a clean-up task. This file states the
targets, how they are measured, the budgets CI enforces, and the rules that keep them true.

## Targets

| Surface | Target | Measured on 2026-11-28 (production build) |
|---|---|---|
| Public pages: `/`, `/pricing`, `/docs`, `/docs/*`, `/demo` | Lighthouse 100 in performance, accessibility, best practices and SEO (mobile profile) | 100 / 100 / 100 / 100 on all five. LCP 0.75–1.05 s, TBT 7–9 ms, CLS 0 |
| Workspace: projects, project, run | Lighthouse performance ≥ 95 (desktop profile), accessibility and best practices 100 | 100 / 100 / 100 on all three, with a 10,000-scenario run |
| Run page interaction, 10,000 scenarios, CPU slowed 4× | Worst input-to-paint ≤ 200 ms | Keyboard 24–48 ms, filtering 64–80 ms, opening a scenario 16–24 ms |
| Run page scrolling, 10,000 rows, CPU slowed 4× | 95th-percentile frame ≤ 50 ms | 18 ms (median 16.6 ms, worst 28 ms) |
| Run page DOM size | Does not grow with the run | 590 nodes; 38 of 10,000 rows in the DOM |

Lighthouse scores are synthetic. They are a tripwire, not the goal: nothing is removed, hidden
from the audit or made less accessible to raise one.

## How to measure

Both commands need a Chrome or Chromium binary; set `CHROME_PATH` if it is not found.

**Public pages** (Lighthouse CI, three runs per page, median asserted):

```bash
npm run build -w @x1991/parity-web
npm run perf:public -w @x1991/parity-web      # budgets in apps/web/lighthouserc.cjs
```

**Workspace** (signed in, 10,000-scenario run, in the local Workers runtime):

```bash
npm run cf:db -w @x1991/parity-web
PARITY_INGEST_MAX_BODY_BYTES=20971520 npm run cf:preview -w @x1991/parity-web   # leave running
npm run perf:workspace -w @x1991/parity-web   # budgets at the top of scripts/perf-workspace.mjs
```

`perf:workspace` uploads a generated 10,000-scenario report (10.8 MB) through the real ingestion
endpoint, reads it back through the real API, runs Lighthouse on the signed-in pages and then
drives the run page: 30 keyboard moves, a typed filter, opening a scenario, and a scroll through
all 10,000 rows. It deletes what it created. `--json file` writes every number.

The preview is a production build in workerd; it does not compress responses, and the Cloudflare
edge does. The benchmark therefore puts a small compressing proxy in front of the browser by
default. `--no-edge-compression` measures the raw preview.

CI runs both in `.github/workflows/performance.yml`: public pages on every change to the web
app, the workspace benchmark on `main`, weekly and on demand. The interaction budgets assume a
developer-class machine slowed 4×; a shared CI runner is already several times slower, so CI
runs the benchmark with `--cpu-slowdown 1`.

Run Lighthouse in **both colour schemes** before changing a colour: a local Chrome follows the
machine's theme, CI runs light. `--chrome-flags="--blink-settings=preferredColorScheme=1"`
forces light, `=0` dark.

## Budgets enforced

Public pages (`lighthouserc.cjs`): accessibility, best practices and SEO exactly 100;
performance ≥ 95 (the target is 100; the margin absorbs machine noise); LCP ≤ 2.0 s;
TBT ≤ 150 ms; CLS ≤ 0.02; script ≤ 220 KB transferred; total ≤ 470 KB; **zero third-party
requests**.

Workspace (`scripts/perf-workspace.mjs`): desktop performance ≥ 95; accessibility and best
practices 100; worst interaction ≤ 200 ms; scroll p95 frame ≤ 50 ms; ≤ 2,500 DOM nodes; the list
must show all 10,000 scenarios.

## Rules that keep it true

1. **Nothing from the workspace may load on a public page.** Clerk is mounted only by
   `src/components/auth/clerk-boundary.tsx`, used by the `/app`, `/sign-in` and `/sign-up`
   layouts, and the middleware (`src/proxy.ts`) matches only those routes and the session API.
   Never put a provider, analytics script or session check in the root layout. The
   zero-third-party budget fails the build if this slips.
2. **Public pages are static.** Every public route must stay `○` or `●` in the `next build`
   route table. A `ƒ` on a public page is a regression.
3. **Heavy things load when they are needed.** The landing page's embedded diff viewer and its
   data are fetched when the panel is about to scroll into view, and rendered in a transition.
   Syntax highlighting happens at build time; Shiki is not shipped to the browser.
4. **Lists are virtualised.** Scenario list, runs table and JSON diff render only visible rows.
   A new list of unbounded length must do the same.
5. **A large run must be usable before it has fully arrived.** The run page requests the first
   200 rows (`?limit=200`) and the whole run in parallel, shows the first as soon as it lands
   and swaps in the full list without losing selection or loaded details.
6. **Queries must not depend on planner statistics being fresh.** Reading a run joins rows and
   review rollups in code, not in SQL: straight after a large upload the SQL join was planned
   as a nested loop and took 22 s for 10,000 scenarios; the two plain queries take ~80 ms.
7. **Text contrast is a token decision.** `--x-fg-3` is the lightest text colour and passes
   4.5:1 on every surface in both themes. Do not introduce a lighter one.
8. **Interactive targets are at least 24 px tall** (the compact `h-6` and `h-7` controls are
   lifted to that by a rule in `globals.css`, because the workspace root font size is 13 px).

## Known gaps

- **Compression in production** is verified for pages (the pre-launch site answers with Brotli).
  It still has to be confirmed for the run API on the first full deployment; without it the
  10,000-scenario row list is 3.8 MB and the run page measures 80 on the desktop profile.
- **Mobile profile on the run page: 94** (LCP 3.0 s on simulated slow 4G with 4× CPU slowdown).
  The workspace is a desktop tool and the budget is on the desktop profile; the mobile figure
  is reported as a stress test.
- **10,000 scenarios do not fit the default upload limit.** The service accepts 10,000
  scenarios but 8 MB by default (20 MB at most); a 10,000-scenario report is 10.8 MB even with
  tiny response bodies, so the benchmark raises the limit. The two limits should be reconciled,
  and the CLI should compress uploads.
- **More than 10,000 scenarios** is not a hosted case (the service refuses it). The local HTML
  report for very large runs has not been measured.
- **Fonts are 138 KB** on public pages (Geist Sans and Geist Mono, full variable files).
  Subsetting to Latin would roughly halve that. Scores are already 100, so it is not done yet.
- Measured on one developer machine and in local workerd, not on deployed infrastructure or
  real devices.

## Clerk and the best-practices score

With a Clerk key in the build, the first signed-in page (`/app`) scores below 100 on Lighthouse
best practices: Clerk's hosted script loads its bot-protection probe from `protect.clerk.com`,
which sets third-party cookies. That protection stays on. It is not disabled, deferred or hidden
from the audit to raise a synthetic score, and the benchmark keeps reporting it. CI builds without
a Clerk key (local identities), which is why the budget passes there.

## Why CI judges the median of five samples

The workspace benchmark failed on commits that changed no web code (`/app` scored 87, then 98 on the
next commit) and once on filtering at 240 ms. A shared runner's speed varies more than the margin
between a good page and the budget, so one sample decides nothing.

CI therefore runs `--samples 5`: every Lighthouse audit and every interaction measurement is taken
five times and the **median** is compared with the budget. Each page is requested once beforehand so
that the server's first compile is not measured. The budgets are unchanged (performance 95,
interactions 200 ms, scroll p95 50 ms, 2,500 DOM nodes). Accessibility and best practices do not
depend on load, so the **worst** of the five counts there, as does the largest DOM. The samples are
printed and stored in the artifact; a wide spread is worth a look even when the median passes.

What this cannot do: tell a real 5% slowdown from runner noise. For that, measure locally with
`--cpu-slowdown 4` on a quiet machine, which is what the budgets were set against.

## Known limits of these measurements (2026-11-28)

- **Run page layout shift.** Cumulative layout shift on the run page is 0.034 on desktop (it was
  0.001 before the run view was reworked). The loading skeleton is not the same height as the
  header, workflow line and difference list that replace it, so the diff moves once when the
  selected scenario arrives. It is inside Lighthouse's "good" range (under 0.1) and the page
  still scores 100, but it is a real shift. The fix is a skeleton that reserves the final
  layout; it has not been done.
- **Mobile profile on the run page.** Performance is 93–94 with LCP about 3.1 s under
  Lighthouse's slow-4G, 4× CPU profile. The workspace target is the desktop profile; the mobile
  number is reported, not budgeted.
- **Lighthouse CI covers five public pages**, not every documentation page, and runs against a
  local server. It does not measure the deployed site, the network path to it, or real devices.
- **Workspace numbers come from the local Workers runtime** with a local Postgres. Latency to
  the production database and to object storage is not in them.
- **Simulated throttling.** Scores use Lighthouse's simulated network and CPU; they move by a
  point or two between runs and machines. Budgets assert the median of three runs.
- **Clerk.** See the section above: with a Clerk key the first signed-in page reports
  third-party cookies from Clerk's bot protection, which stays enabled.
