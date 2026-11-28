import type { ReactNode } from 'react';

/**
 * Static renderings of the Parity interface for the landing page.
 *
 * Every value is copied from the engine reports of the Shop API example
 * (fixtures/reports), the same data the interactive demo runs on. They are
 * markup only: no script, no data fetch.
 */

function Dot({ tone = 'bad', ring = false }: { tone?: 'bad' | 'ok' | 'warn'; ring?: boolean }) {
  return <i aria-hidden className={`pv-dot is-${tone}${ring ? ' is-ring' : ''}`} />;
}

function Frame({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div role="group" aria-label={label} className={`pv ${className}`}>
      {children}
    </div>
  );
}

const STEPS: Array<{ name: string; request: string; status: number; changed?: boolean }> = [
  { name: 'Create a customer', request: 'POST /customers', status: 201 },
  { name: 'Create an order for that customer', request: 'POST /orders', status: 201 },
  { name: 'Apply a discount', request: 'POST /orders/ord_1014/discount', status: 200 },
  { name: 'Retrieve the order', request: 'GET /orders/ord_1014', status: 200, changed: true },
];

function Timeline() {
  return (
    <ol className="pv-steps">
      {STEPS.map((step, index) => (
        <li key={step.name} className={step.changed ? 'is-selected' : undefined}>
          <span className="pv-n">{index + 1}</span>
          <Dot tone={step.changed ? 'bad' : 'ok'} />
          <span className="pv-step-text">
            <span>{step.name}</span>
            <code>{step.request}</code>
          </span>
          <code className="pv-status">{step.status}</code>
          <span className="sr-only">{step.changed ? 'Changed' : 'Unchanged'}</span>
        </li>
      ))}
    </ol>
  );
}

type Row = [baseline: string, candidate: string, kind?: 'changed' | 'matched'];

function SideBySide({ rows }: { rows: Row[] }) {
  return (
    <div className="pv-sbs">
      <div className="pv-sbs-head">
        <span>
          <span className="x-side">Baseline</span>
        </span>
        <span>
          <span className="x-side" data-side="candidate">
            Candidate
          </span>
        </span>
      </div>
      {rows.map(([baseline, candidate, kind], index) => (
        <div key={index} className={`pv-sbs-row${kind ? ` is-${kind}` : ''}`}>
          <code>
            {kind === 'matched' ? <i aria-hidden>≈</i> : null}
            {baseline}
          </code>
          <code>
            {kind === 'matched' ? <i aria-hidden>≈</i> : null}
            {candidate}
          </code>
        </div>
      ))}
    </div>
  );
}

/**
 * One regression, start to finish: four requests that answer identically in
 * both versions, and the one read that shows the state behind them differs.
 */
export function RunVisual() {
  return (
    <Frame label="The order lifecycle workflow compared across two versions" className="pv-hero">
      <table>
        <caption>
          <span>Order lifecycle with discount</span>
          <span className="pv-verdict">
            <Dot />
            Behaviour changed
          </span>
        </caption>
        <thead>
          <tr>
            <td />
            <th scope="col">
              <span className="x-side">Baseline</span>
            </th>
            <th scope="col">
              <span className="x-side" data-side="candidate">
                Candidate
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {STEPS.map((step, index) => (
            <tr key={step.name} className="pv-hero-step">
              <th scope="row">
                <span className="pv-n">{index + 1}</span>
                <span>{step.name}</span>
                <code>{step.request}</code>
              </th>
              <td>{step.status}</td>
              <td>{step.status}</td>
            </tr>
          ))}
          <tr className="pv-hero-diff">
            <th scope="row">
              <code>$.discount</code>
            </th>
            <td>{'{ "code": "WELCOME10", "percent": 10 }'}</td>
            <td>null</td>
          </tr>
          <tr className="pv-hero-diff">
            <th scope="row">
              <code>$.total</code>
            </th>
            <td>57.59</td>
            <td>63.99</td>
          </tr>
        </tbody>
      </table>
    </Frame>
  );
}

/** Variables extracted per environment, and the identifiers matched because of them. */
export function WorkflowVisual() {
  return (
    <Frame label="Variables extracted by the order lifecycle workflow" className="pv-workflow">
      <div className="pv-workflow-steps">
        <p className="pv-label">Order lifecycle with discount</p>
        <Timeline />
      </div>
      <div className="pv-workflow-vars">
        <p className="pv-label">Variables</p>
        <table className="pv-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">
                <span className="x-side">Baseline</span>
              </th>
              <th scope="col">
                <span className="x-side" data-side="candidate">
                  Candidate
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">customer_id</th>
              <td>cus_1012</td>
              <td>cus_9c6d38f3bb</td>
            </tr>
            <tr>
              <th scope="row">order_id</th>
              <td>ord_1014</td>
              <td>ord_af278cf8fa</td>
            </tr>
          </tbody>
        </table>
        <p className="pv-label pv-label-row">
          Step 4 response <span>≈ 2 excluded by rules</span>
        </p>
        <SideBySide
          rows={[
            ['"id": "ord_1014",', '"id": "ord_af278cf8fa",', 'matched'],
            ['"customer_id": "cus_1012",', '"customer_id": "cus_9c6d38f3bb",', 'matched'],
            ['"discount": { "code": "WELCOME10", … },', '"discount": null,', 'changed'],
          ]}
        />
      </div>
    </Frame>
  );
}

const RUNS: Array<{ title: string; ref?: string; revisions: string; result: Array<[string, 'bad' | 'warn' | 'plain']>; tone: 'bad' | 'warn' | 'ok'; duration: string }> = [
  { title: 'Pull request #128', ref: 'release/2.0', revisions: '1cfa25e → 20452dc', result: [['14 changed', 'bad'], ['2 inconclusive', 'plain'], ['73 unchanged', 'plain']], tone: 'bad', duration: '1.8 s' },
  { title: 'Pull request #127', ref: 'chore/upgrade-runtime', revisions: '2189bd8 → 2c42ec9', result: [['89 errors', 'warn'], ['0 unchanged', 'plain']], tone: 'warn', duration: '2.0 s' },
  { title: 'Pull request #124', ref: 'fix/payment-retries', revisions: '2189bd8 → 79d93d4', result: [['2 changed', 'bad'], ['2 inconclusive', 'plain'], ['85 unchanged', 'plain']], tone: 'bad', duration: '2.3 s' },
  { title: 'main', revisions: '677bf94 → 9f9557f', result: [['2 inconclusive', 'plain'], ['87 unchanged', 'plain']], tone: 'ok', duration: '3.1 s' },
];

/** Run history: a regression, an outage and a clean run look different. */
export function RunsVisual() {
  return (
    <Frame label="Run history of the Shop API example" className="pv-runs">
      <table className="pv-table pv-runs-table">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">Baseline → candidate</th>
            <th scope="col">Result</th>
            <th scope="col">Duration</th>
          </tr>
        </thead>
        <tbody>
          {RUNS.map((run) => (
            <tr key={run.revisions}>
              <th scope="row">
                <span className="pv-run-name">
                  <Dot tone={run.tone} />
                  <span>
                    {run.title}
                    {run.ref ? <code>{run.ref}</code> : null}
                  </span>
                </span>
              </th>
              <td>{run.revisions}</td>
              <td className="pv-result">
                {run.result.map(([text, tone]) => (
                  <span key={text} className={`is-${tone}`}>
                    {text}
                  </span>
                ))}
              </td>
              <td>{run.duration}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Frame>
  );
}

const REVIEW: Array<{ text: ReactNode; decision: string; open?: boolean }> = [
  {
    text: (
      <>
        <code>$.discount</code> changed from <code>{'{"code":"WELCOME10","percent":10}'}</code> to <code>null</code>.
      </>
    ),
    decision: 'Regression',
  },
  {
    text: (
      <>
        <code>$.total</code> changed from <code>57.59</code> to <code>63.99</code> (Δ +6.4).
      </>
    ),
    decision: 'Regression',
  },
  {
    text: (
      <>
        Assertion <code>$.discount.code equals &quot;WELCOME10&quot;</code> holds in the baseline but fails in the candidate.
      </>
    ),
    decision: 'Unreviewed',
    open: true,
  },
];

/** Classifying the differences of one step. */
export function ReviewVisual() {
  return (
    <Frame label="Reviewing the differences of one step" className="pv-review">
      <p className="pv-box-head">
        What changed <span>3</span>
        <em>2/3 reviewed</em>
      </p>
      <ul className="pv-review-list">
        {REVIEW.map((item, index) => (
          <li key={index}>
            <p>{item.text}</p>
            <span className={`pv-select${item.open ? ' is-open' : ''}`}>
              {item.decision}
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M2 3.75 5 6.75l3-3" />
              </svg>
            </span>
          </li>
        ))}
      </ul>
    </Frame>
  );
}

/** The end of a real `parity compare` in the Shop API example. */
export function TerminalVisual() {
  return (
    <Frame label="Output of parity compare" className="pv-term">
      <pre>
        <span className="pv-dim">$</span> parity compare{'\n\n'}
        {'  '}89 scenarios  ·  73 unchanged  ·  <span className="pv-bad">14 changed</span>  ·  <span className="pv-warn">2 inconclusive</span>
        {'\n'}
        {'  '}42 differences · 209 requests · seed 42{'\n\n'}
        {'  '}
        <span className="pv-bad">✗ Behaviour changed in 14 of 89 scenarios</span>
        {'\n'}
        {'    '}
        <span className="pv-dim">policy: 14 scenarios with behavioural changes → exit 1</span>
      </pre>
    </Frame>
  );
}
