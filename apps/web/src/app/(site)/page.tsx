import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { buttonClass, cn, StatusDot } from '@x1991/ui';
import { CodeBlock } from '@/components/site/code-block';
import { DemoPanel } from '@/components/site/demo-panel';
import { JsonLd } from '@/components/site/json-ld';
import { BILLING_NOTE, PLANS } from '@/components/site/pricing-data';
import { Transcript } from '@/components/site/transcript';
import { SITE } from '@/lib/site';

export const metadata: Metadata = {
  title: { absolute: `${SITE.name} — ${SITE.tagline}` },
  description: SITE.description,
  alternates: { canonical: '/' },
  openGraph: { type: 'website', url: '/', title: `${SITE.name} — ${SITE.tagline}`, description: SITE.description },
};

const INSTALL = `# Build the CLI from source (needs a Rust toolchain)
git clone ${SITE.repository} && cd parity
cargo install --path crates/parity-cli

# In your API's repository
parity init
parity compare`;

const ACTION = `- name: Check API behaviour
  uses: x1991labs/parity-action@v1
  with:
    baseline: http://localhost:8080
    candidate: http://localhost:8081
    config: parity.yaml`;

// Copied from a real run of `parity compare` in examples/shop-api (11 of the 14 changed scenarios are cut).
const COMPARE_OUTPUT = `
  baseline   http://localhost:8080
  candidate  http://localhost:8081
  scenarios  89 from 3 sources · seed 42 · concurrency 8

  ✗ GET /products/{sku} · valid request  openapi · 2ms
      ~ \`$.price\` changed type from number to string (39.99 → "39.99").
      + \`$.currency\` was added ("EUR").

  ✗ Order lifecycle with discount  workflow · 4 steps · 3ms
      step 4 · Retrieve the order · GET /orders/ord_1014
      ~ \`$.discount\` changed from {"code":"WELCOME10","percent":10} to null.
      ~ \`$.total\` changed from 57.59 to 63.99 (Δ +6.4).

  …  12 more changed scenarios

  ? GET /health · valid request
      Every difference also appears between two runs of the baseline, so it
      cannot be attributed to the candidate. Add ignore rules for: $.uptime_ms.

  89 scenarios  ·  73 unchanged  ·  14 changed  ·  2 inconclusive
  42 differences · 209 requests · 0.0s · seed 42

  ✗ Behaviour changed in 14 of 89 scenarios
    policy: 14 scenarios with behavioural changes → exit 1
`;

const EXIT_CODES: Array<[string, string]> = [
  ['0', 'No policy violation'],
  ['1', 'Behavioural changes'],
  ['2', 'Environment errors — nothing can be concluded'],
  ['3', 'Invalid configuration or usage'],
  ['4', 'Inconclusive, or nothing was compared'],
];

function Section({ id, title, lede, children, className }: { id: string; title: string; lede?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section aria-labelledby={`${id}-title`} className={cn('border-t border-line', className)}>
      <div className="mx-auto max-w-[1120px] px-5 py-14 md:py-20">
        <div className="max-w-[640px]">
          <h2 id={`${id}-title`} className="text-[22px] font-semibold leading-tight tracking-[-0.02em] text-fg md:text-[26px]">
            {title}
          </h2>
          {lede ? <p className="mt-3 text-[15px] leading-relaxed text-fg-2">{lede}</p> : null}
        </div>
        <div className="mt-9">{children}</div>
      </div>
    </section>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="rounded-[4px] border border-line bg-surface px-1 py-px font-mono text-[0.88em] text-fg">{children}</code>;
}

/** One claim with the concrete thing that backs it. */
function Difference({ title, children, example }: { title: string; children: ReactNode; example: ReactNode }) {
  return (
    <div className="grid gap-x-12 gap-y-5 border-t border-line py-8 first:border-t-0 first:pt-0 last:pb-0 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <div>
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">{title}</h3>
        <div className="mt-2 space-y-2.5 text-[14px] leading-relaxed text-fg-2">{children}</div>
      </div>
      <div className="min-w-0">{example}</div>
    </div>
  );
}

function ExampleFrame({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <figure className="overflow-hidden rounded-[8px] border border-line">
      <div className="overflow-x-auto">{children}</div>
      <figcaption className="border-t border-line bg-surface px-3.5 py-2 text-[11.5px] leading-relaxed text-fg-3">{caption}</figcaption>
    </figure>
  );
}

export default function LandingPage() {
  const structured = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: SITE.name,
    description: SITE.description,
    url: SITE.url,
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'macOS, Linux',
    softwareVersion: SITE.version,
    license: 'https://www.apache.org/licenses/LICENSE-2.0',
    codeRepository: SITE.repository,
    publisher: { '@type': 'Organization', name: SITE.company },
    offers: PLANS.map((plan) => ({
      '@type': 'Offer',
      name: plan.name,
      price: plan.amount,
      priceCurrency: 'USD',
      description: plan.proposed ? `${plan.summary} Proposed pricing; billing is not live.` : plan.summary,
      url: `${SITE.url}/pricing`,
    })),
  };

  return (
    <main>
      <JsonLd data={structured} />

      {/* Hero */}
      <section className="mx-auto max-w-[1120px] px-5 pb-10 pt-14 md:pb-14 md:pt-24">
        <div className="grid items-end gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_460px]">
          <div>
            <p className="font-mono text-[12px] text-fg-3">Behavioural regression testing for APIs</p>
            <h1 className="mt-4 text-[34px] font-semibold leading-[1.06] tracking-[-0.035em] text-fg sm:text-[46px] md:text-[56px]">
              Your code changed.
              <br />
              <span className="text-fg-3">Did its behaviour?</span>
            </h1>
            <p className="mt-5 max-w-[520px] text-[16px] leading-relaxed text-fg-2 md:text-[17px]">{SITE.description}</p>
            <div className="mt-7 flex flex-wrap items-center gap-2.5">
              <Link href="/docs/quickstart" className={buttonClass('primary', 'lg')}>
                Get started
              </Link>
              <Link href="/demo" className={buttonClass('secondary', 'lg')}>
                Explore the demo
              </Link>
            </div>
            <p className="mt-4 text-[12.5px] text-fg-3">Open source CLI. Runs on your machine and in CI. No account required.</p>
          </div>
          <CodeBlock code={INSTALL} lang="bash" title="Install and first run" aside={<span className="hidden text-[11.5px] text-fg-3 sm:inline">Prebuilt binaries are planned</span>} />
        </div>
      </section>

      {/* Product demonstration */}
      <div className="mx-auto max-w-[1360px] px-3 pb-16 sm:px-5 md:pb-24">
        <DemoPanel />
        <p className="mx-auto mt-3 max-w-[1120px] px-2 text-[12.5px] leading-relaxed text-fg-3 sm:px-0">
          This is the real comparison view on a real engine report. Step 3 answers <span className="font-mono">200</span> in both versions; only reading the order back in step 4 shows that the candidate never saved the discount.
        </p>
      </div>

      {/* Two workflows */}
      <Section
        id="workflows"
        title="Two ways to run it"
        lede="Compare two running versions from your terminal while you work, then let CI make the same comparison on every pull request."
      >
        <div className="grid gap-x-12 gap-y-5 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)]">
          <div>
            <h3 className="flex items-baseline gap-2.5 text-[15px] font-semibold text-fg">
              <span className="font-mono text-[12px] font-normal text-fg-3">01</span>Compare
            </h3>
            <p className="mt-2 text-[14px] leading-relaxed text-fg-2">
              Start the version you trust and the version under review, then run <Code>parity compare</Code>. Parity sends every scenario to both, compares the responses under your rules, and names each difference by its path.
            </p>
            <p className="mt-2.5 text-[14px] leading-relaxed text-fg-2">
              <Code>parity report --open</Code> turns the same run into a self-contained HTML report.
            </p>
          </div>
          <div className="min-w-0">
            <Transcript command="parity compare" output={COMPARE_OUTPUT} title="examples/shop-api" />
            <p className="mt-2.5 text-[12px] text-fg-3">
              Real output from the{' '}
              <Link href="/docs/examples" className="x-link">
                Shop API example
              </Link>
              , trimmed.
            </p>
          </div>
        </div>
        <div className="mt-12 grid gap-x-12 gap-y-5 border-t border-line pt-12 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)]">
          <div>
            <h3 className="flex items-baseline gap-2.5 text-[15px] font-semibold text-fg">
              <span className="font-mono text-[12px] font-normal text-fg-3">02</span>CI
            </h3>
            <p className="mt-2 text-[14px] leading-relaxed text-fg-2">
              The GitHub Action runs the same comparison in your workflow, writes the differences to the job summary, attaches the reports, and fails the job by exit code.
            </p>
            <p className="mt-2.5 text-[14px] leading-relaxed text-fg-2">Make it a required status check to stop unreviewed behaviour changes from merging.</p>
          </div>
          <div className="min-w-0">
            <CodeBlock code={ACTION} lang="yaml" title=".github/workflows/parity.yml" />
            <p className="mt-2.5 text-[12px] leading-relaxed text-fg-3">
              Pre-release: the action lives in this repository and is not on the Marketplace yet. See{' '}
              <Link href="/docs/github-actions" className="x-link">
                the GitHub Actions guide
              </Link>{' '}
              for how to use it today.
            </p>
            <table className="mt-6 w-full border-collapse text-[13px]">
              <caption className="pb-2 text-left text-[12px] font-medium text-fg">Exit codes</caption>
              <tbody>
                {EXIT_CODES.map(([code, meaning]) => (
                  <tr key={code} className="border-t border-line">
                    <th scope="row" className="w-10 py-1.5 text-left font-mono font-normal text-fg">
                      {code}
                    </th>
                    <td className="py-1.5 text-fg-2">{meaning}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <p className="mt-10 border-t border-line pt-4 text-[13px] text-fg-3">
          <span className="font-medium text-fg-2">Watch</span> — continuous comparison of deployed environments — is planned and not available yet.
        </p>
      </Section>

      {/* What is different */}
      <Section id="different" title="What it does differently" lede="Four properties, each with the example from this repository that demonstrates it.">
        <Difference
          title="Stateful workflows, one variable context per environment"
          example={
            <ExampleFrame caption="Order lifecycle with discount, from the Shop API example. The identifiers differ and are not reported; the missing discount is.">
              <table className="w-full min-w-[520px] border-collapse text-left font-mono text-[11.5px] leading-relaxed">
                <thead>
                  <tr className="bg-surface text-fg-3">
                    <th className="px-3.5 py-2 font-normal">Step</th>
                    <th className="px-3 py-2 font-normal">Baseline</th>
                    <th className="px-3 py-2 font-normal">Candidate</th>
                  </tr>
                </thead>
                <tbody className="text-fg-2">
                  <tr className="border-t border-line">
                    <td className="px-3.5 py-2 text-fg">POST /orders</td>
                    <td className="px-3 py-2">201 · order_id = ord_1014</td>
                    <td className="px-3 py-2">201 · order_id = ord_af278cf8fa</td>
                  </tr>
                  <tr className="border-t border-line">
                    <td className="px-3.5 py-2 text-fg">POST /orders/{'{{order_id}}'}/discount</td>
                    <td className="px-3 py-2">200</td>
                    <td className="px-3 py-2">200</td>
                  </tr>
                  <tr className="border-t border-line">
                    <td className="px-3.5 py-2 text-fg">GET /orders/{'{{order_id}}'}</td>
                    <td className="px-3 py-2">discount.code = WELCOME10 · total 57.59</td>
                    <td className="bg-bad-soft px-3 py-2 text-fg">discount = null · total 63.99</td>
                  </tr>
                </tbody>
              </table>
            </ExampleFrame>
          }
        >
          <p>
            A workflow creates a resource, extracts its identifier and uses it in later steps. Each environment keeps its own variables, so an ID generated by the baseline is never sent to the candidate.
          </p>
          <p>Extracted values are correlated automatically: two different order IDs that mean the same order are not a difference. The state behind them is.</p>
        </Difference>

        <Difference
          title="Three distinct outcomes"
          example={
            <ExampleFrame caption="Messages as the CLI prints them. A run with only environment errors exits 2, never 1.">
              <ul className="divide-y divide-line text-[12.5px] leading-relaxed">
                <li className="flex gap-3 px-3.5 py-2.5">
                  <StatusDot tone="bad" className="mt-0.5" />
                  <div className="min-w-0">
                    <p className="font-medium text-fg">Changed</p>
                    <p className="font-mono text-[11.5px] text-fg-2">`$.price` changed type from number to string (39.99 → &quot;39.99&quot;).</p>
                  </div>
                </li>
                <li className="flex gap-3 px-3.5 py-2.5">
                  <StatusDot tone="warn" className="mt-0.5" />
                  <div className="min-w-0">
                    <p className="font-medium text-fg">Environment error</p>
                    <p className="font-mono text-[11.5px] text-fg-2">The candidate environment failed: connection refused. This is an infrastructure failure, not a behavioural result.</p>
                  </div>
                </li>
                <li className="flex gap-3 px-3.5 py-2.5">
                  <StatusDot tone="warn" shape="ring" className="mt-0.5" />
                  <div className="min-w-0">
                    <p className="font-medium text-fg">Inconclusive</p>
                    <p className="font-mono text-[11.5px] text-fg-2">Every difference also appears between two runs of the baseline, so it cannot be attributed to the candidate.</p>
                  </div>
                </li>
              </ul>
            </ExampleFrame>
          }
        >
          <p>
            A behavioural change, an environment that could not be reached, and a comparison that proved nothing are different facts, and Parity never folds them into one red mark.
          </p>
          <p>Each has its own exit code and its own policy, so an outage in the test environment cannot be mistaken for a regression — or for a pass.</p>
        </Difference>

        <Difference
          title="Deterministic"
          example={
            <ExampleFrame caption="Output of parity validate in the Shop API example. The fingerprint covers the comparison and generation settings.">
              <pre className="px-3.5 py-3 font-mono text-[11.5px] leading-[1.7] text-fg-2">
                {'  '}
                <span className="term-ok">✓</span> openapi{'   '}openapi.yaml{'  '}
                <span className="term-dim">82 scenarios</span>
                {'\n  '}
                <span className="term-ok">✓</span> workflow{'  '}tests/parity{'  '}
                <span className="term-dim">5 scenarios</span>
                {'\n  '}
                <span className="term-ok">✓</span> request{'   '}tests/requests.yaml{'  '}
                <span className="term-dim">2 scenarios</span>
                {'\n\n  '}89 scenarios selected (60 mutating) · <span className="text-fg">seed 42</span> · <span className="term-dim">sha256:ebc8d505a4c8</span>
              </pre>
            </ExampleFrame>
          }
        >
          <p>No model decides a result. Scenarios are generated from your OpenAPI document by fixed rules and a seed; the same document and seed give the same scenarios, in the same order.</p>
          <p>Comparison is a pure function of the two responses and your rules. A difference is reported with its path and both values, so you can check it by hand.</p>
        </Difference>

        <Difference
          title="Runs where your code runs"
          example={
            <ExampleFrame caption="A request as recorded in the report. Credentials are replaced before the report is written to disk.">
              <pre className="px-3.5 py-3 font-mono text-[11.5px] leading-[1.7] text-fg-2">
                {`{
  "method": "GET",
  "url": "http://localhost:8080/orders/ord_1014",
  "headers": {
    "accept": "application/json",
    "authorization": `}
                <span className="text-fg">&quot;[REDACTED]&quot;</span>
                {`
  }
}`}
              </pre>
            </ExampleFrame>
          }
        >
          <p>The CLI runs on your machine or your CI runner and talks to your environments directly. Nothing has to be reachable from the internet, and no account is needed.</p>
          <p>
            The hosted workspace is optional and only ever receives finished, redacted results. See{' '}
            <Link href="/docs/security" className="x-link text-fg">
              security and data handling
            </Link>
            .
          </p>
        </Difference>
      </Section>

      {/* How it works */}
      <Section id="how" title="How it works">
        <ol className="grid gap-x-8 gap-y-8 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ['Point it at two versions', 'A baseline you trust and a candidate under review — two local processes, two containers in CI, or two test deployments.'],
            ['Give it scenarios', 'Generated from an OpenAPI 3 document, written as YAML workflows or single requests, or imported from a Postman collection.'],
            ['It runs both and compares', 'Each request goes to both environments. Status, chosen headers and JSON bodies are compared under your ignore, tolerance and array rules.'],
            ['Read the verdict', 'A terminal summary, a JSON report, optional HTML, JUnit and Markdown, and an exit code your pipeline can act on.'],
          ].map(([title, text], index) => (
            <li key={title} className="border-t border-line-strong pt-4">
              <span className="font-mono text-[12px] text-fg-3">{String(index + 1).padStart(2, '0')}</span>
              <h3 className="mt-2 text-[14px] font-semibold text-fg">{title}</h3>
              <p className="mt-1.5 text-[13.5px] leading-relaxed text-fg-2">{text}</p>
            </li>
          ))}
        </ol>
        <p className="mt-10 max-w-[640px] text-[13px] leading-relaxed text-fg-3">
          Parity compares the scenarios it is given. An unchanged result means those scenarios behaved the same in both versions — not that the two versions are equivalent.
        </p>
      </Section>

      {/* Pricing summary */}
      <Section
        id="pricing"
        title="Pricing"
        lede="The CLI is free and open source. The hosted workspace is optional."
      >
        <div className="grid overflow-hidden rounded-[8px] border border-line md:grid-cols-3">
          {PLANS.map((plan) => (
            <div key={plan.id} className="border-t border-line p-5 first:border-t-0 md:border-l md:border-t-0 md:first:border-l-0">
              <h3 className="flex items-center gap-2 text-[13px] font-medium text-fg">
                {plan.name}
                {plan.proposed ? <span className="rounded-[4px] border border-line px-1.5 py-px text-[11px] font-normal text-fg-2">Proposed pricing</span> : null}
              </h3>
              <p className="mt-3 flex items-baseline gap-2">
                <span className="tabular text-[24px] font-semibold tracking-[-0.02em] text-fg">{plan.price}</span>
                <span className="text-[12.5px] text-fg-3">{plan.unit}</span>
              </p>
              <p className="mt-2 text-[13.5px] leading-relaxed text-fg-2">{plan.summary}</p>
            </div>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-baseline justify-between gap-x-8 gap-y-2">
          <p className="max-w-[720px] text-[12.5px] leading-relaxed text-fg-3">{BILLING_NOTE}</p>
          <Link href="/pricing" className="x-link text-[13px] text-fg">
            Compare plans
          </Link>
        </div>
      </Section>

      {/* Closing */}
      <section className="border-t border-line">
        <div className="mx-auto flex max-w-[1120px] flex-wrap items-center justify-between gap-x-10 gap-y-5 px-5 py-12">
          <div>
            <h2 className="text-[18px] font-semibold tracking-[-0.015em] text-fg">Try it on the example in five minutes</h2>
            <p className="mt-1.5 text-[14px] text-fg-2">Two local servers, one command, fourteen changed scenarios to read through.</p>
          </div>
          <div className="flex flex-wrap gap-2.5">
            <Link href="/docs/quickstart" className={buttonClass('primary', 'lg')}>
              Read the quickstart
            </Link>
            <a href={SITE.repository} rel="noopener noreferrer" className={buttonClass('secondary', 'lg')}>
              View on GitHub
            </a>
          </div>
        </div>
      </section>
    </main>
  );
}
