import { Fragment } from 'react';
import { Button, Divider, Footer, Heading, KeyValue, KeyValueList, Label, Layout, Spacer, Stat, StatRow, Text } from '../../components/index.ts';
import { cleanText, count, formatCount, httpUrl, plural, shortRevision, unlinkable } from '../../sanitize.ts';
import { cls, font, light, type Tone } from '../../theme.ts';
import type { RunFailedProps, TemplateDefinition } from '../../types.ts';

/**
 * parity/run-failed — sent when a Parity run finds behaviour changes, or cannot verify a run
 * because scenarios errored or were inconclusive.
 *
 * Caller guidance:
 *  - Pass `listUnsubscribeHeaders(unsubscribeUrl)` as `EmailMessage.headers` (see README).
 *  - `topChanges` may be the full list or already truncated; at most 5 are shown and "+N more"
 *    is derived from `summary`, so keep `summary` accurate.
 */

const MAX_CHANGES = 5;

interface Model {
  project: string;
  org: string;
  runUrl: string;
  unsubscribeUrl: string;
  repository?: string;
  pullRequest?: number;
  baseline?: string;
  candidate?: string;
  summary: RunFailedProps['summary'];
  changes: { scenario: string; message: string }[];
  more: number;
  subject: string;
  headline: string;
  detail?: string;
  preview: string;
}

function scenarios(n: number): string {
  return `${formatCount(n)} ${plural(n, 'scenario', 'scenarios')}`;
}

function prepare(props: RunFailedProps): Model {
  const runUrl = httpUrl(props.runUrl, 'runUrl');
  const unsubscribeUrl = httpUrl(props.unsubscribeUrl, 'unsubscribeUrl');

  const s = props.summary ?? ({} as RunFailedProps['summary']);
  const summary = {
    total: count(s.total, 'summary.total'),
    unchanged: count(s.unchanged, 'summary.unchanged'),
    changed: count(s.changed, 'summary.changed'),
    errors: count(s.errors, 'summary.errors'),
    inconclusive: count(s.inconclusive, 'summary.inconclusive'),
  };

  const project = cleanText(props.projectName, 80) || 'your project';
  const org = cleanText(props.orgName, 80);
  const repository = cleanText(props.repository, 140) || undefined;
  const pullRequest =
    typeof props.pullRequest === 'number' && Number.isSafeInteger(props.pullRequest) && props.pullRequest > 0
      ? props.pullRequest
      : undefined;

  const all = (Array.isArray(props.topChanges) ? props.topChanges : [])
    .map((c) => ({ scenario: cleanText(c?.scenario), message: cleanText(c?.message) }))
    .filter((c) => c.scenario !== '' || c.message !== '');
  const changes = all.slice(0, MAX_CHANGES);
  const failing = summary.changed + summary.errors + summary.inconclusive;
  // When there are behaviour changes the list is about those; otherwise it lists whatever failed.
  const more = Math.max(all.length, summary.changed > 0 ? summary.changed : failing) - changes.length;

  const { changed, errors, inconclusive, total } = summary;
  let subject: string;
  let headline: string;
  let detail: string | undefined;
  if (changed > 0) {
    subject = `Behaviour changed in ${project} — ${formatCount(changed)} of ${scenarios(total)}`;
    headline = `${formatCount(changed)} of ${scenarios(total)} in ${project} behaved differently from the baseline.`;
    const extra = [
      errors > 0 ? `${formatCount(errors)} could not be executed` : '',
      inconclusive > 0 ? `${formatCount(inconclusive)} ${plural(inconclusive, 'was', 'were')} inconclusive` : '',
    ].filter(Boolean);
    if (extra.length > 0) detail = `A further ${extra.join(' and ')}.`;
  } else if (errors > 0) {
    subject = `${project} — ${scenarios(errors)} could not be executed`;
    headline = `${scenarios(errors)} in ${project} could not be executed, so this run is unverified.`;
    if (inconclusive > 0) {
      detail = `A further ${formatCount(inconclusive)} ${plural(inconclusive, 'was', 'were')} inconclusive. No behaviour changes were detected in the rest.`;
    } else {
      detail = 'No behaviour changes were detected in the scenarios that did run.';
    }
  } else if (inconclusive > 0) {
    subject = `${project} — ${scenarios(inconclusive)} ${plural(inconclusive, 'was', 'were')} inconclusive`;
    headline = `${scenarios(inconclusive)} in ${project} ${plural(inconclusive, 'was', 'were')} inconclusive, so this run is unverified.`;
    detail = 'No behaviour changes were detected in the rest.';
  } else {
    subject = `${project} — run failed`;
    headline = `The latest run in ${project} did not pass.`;
  }

  const counts = [
    `${formatCount(changed)} changed`,
    `${formatCount(errors)} ${plural(errors, 'error', 'errors')}`,
    `${formatCount(inconclusive)} inconclusive`,
    `${formatCount(summary.unchanged)} unchanged`,
  ].join(', ');
  const preview = `${counts}.${pullRequest ? ` Pull request #${pullRequest}.` : ''} Review the run before you merge.`;

  return {
    project,
    org,
    runUrl,
    unsubscribeUrl,
    repository,
    pullRequest,
    baseline: shortRevision(props.baselineRevision),
    candidate: shortRevision(props.candidateRevision),
    summary,
    changes,
    more,
    subject,
    headline,
    detail,
    preview,
  };
}

function reason(m: Model): string {
  return `You are receiving this because run notifications are on for ${m.project}${m.org ? ` in ${m.org}` : ''}.`;
}

function tone(n: number, when: Tone): Tone {
  return n > 0 ? when : 'text3';
}

function RunFailedEmail({ m }: { m: Model }) {
  const { summary } = m;
  const hasContext = Boolean(m.repository || m.pullRequest || m.baseline || m.candidate);
  return (
    <Layout
      wordmark="Parity"
      preview={m.preview}
      footer={
        <Footer
          reason={unlinkable(reason(m))}
          unsubscribeUrl={m.unsubscribeUrl}
          unsubscribeLabel="Unsubscribe from run notifications"
          company="Parity is an x1991 Labs product"
        />
      }
    >
      <Heading>{unlinkable(m.headline)}</Heading>
      {m.detail ? (
        <Text tone="text2" size={14} style={{ marginTop: 8 }}>
          {m.detail}
        </Text>
      ) : null}

      <Divider space={22} />
      <StatRow>
        <Stat label="Changed" value={formatCount(summary.changed)} tone={tone(summary.changed, 'red')} />
        <Stat label="Errors" value={formatCount(summary.errors)} tone={tone(summary.errors, 'amber')} />
        <Stat label="Inconclusive" value={formatCount(summary.inconclusive)} tone={tone(summary.inconclusive, 'text')} />
        <Stat label="Unchanged" value={formatCount(summary.unchanged)} tone={tone(summary.unchanged, 'text')} />
      </StatRow>
      <Divider space={22} />

      {hasContext ? (
        <KeyValueList>
          {m.repository ? <KeyValue label="Repository">{unlinkable(m.repository)}</KeyValue> : null}
          {m.pullRequest ? <KeyValue label="Pull request">#{m.pullRequest}</KeyValue> : null}
          {m.baseline && m.candidate ? (
            <KeyValue label="Revisions">
              {unlinkable(m.baseline)} <span className={cls.text3} style={{ color: light.text3 }}>→</span> {unlinkable(m.candidate)}
            </KeyValue>
          ) : m.baseline ? (
            <KeyValue label="Baseline">{unlinkable(m.baseline)}</KeyValue>
          ) : m.candidate ? (
            <KeyValue label="Candidate">{unlinkable(m.candidate)}</KeyValue>
          ) : null}
        </KeyValueList>
      ) : null}

      {m.changes.length > 0 ? (
        <Fragment>
          {hasContext ? <Spacer height={22} /> : null}
          <Label>{summary.changed > 0 ? 'Top changes' : 'What happened'}</Label>
          <Spacer height={6} />
          {m.changes.map((change, i) => (
            <div
              key={i}
              className={cls.border}
              style={{ borderTop: `1px solid ${light.border}`, padding: '10px 0' }}
            >
              {/* Untrusted text: rendered as text only, never as a link. */}
              {change.scenario ? (
                <Text mono size={13}>
                  {unlinkable(change.scenario)}
                </Text>
              ) : null}
              {change.message ? (
                <Text tone="text2" size={13}>
                  {unlinkable(change.message)}
                </Text>
              ) : null}
            </div>
          ))}
          {m.more > 0 ? (
            <div className={cls.border} style={{ borderTop: `1px solid ${light.border}`, padding: '10px 0 0' }}>
              <p className={cls.text3} style={{ margin: 0, fontFamily: font.sans, fontSize: 13, lineHeight: '20px', color: light.text3 }}>
                +{formatCount(m.more)} more in the run
              </p>
            </div>
          ) : null}
        </Fragment>
      ) : null}

      <Spacer height={hasContext || m.changes.length > 0 ? 26 : 4} />
      <Button href={m.runUrl}>Review the run</Button>
    </Layout>
  );
}

/** Hand-written plain-text part: same information, laid out for a monospace-free reader. */
function text(m: Model): string {
  const { summary } = m;
  const lines: string[] = ['Parity', '', m.headline];
  if (m.detail) lines.push(m.detail);

  const stats: [string, number][] = [
    ['Changed', summary.changed],
    ['Errors', summary.errors],
    ['Inconclusive', summary.inconclusive],
    ['Unchanged', summary.unchanged],
  ];
  lines.push('');
  for (const [label, value] of stats) lines.push(`  ${`${label}:`.padEnd(14)}${formatCount(value)}`);

  const context: [string, string][] = [];
  if (m.repository) context.push(['Repository', m.repository]);
  if (m.pullRequest) context.push(['Pull request', `#${m.pullRequest}`]);
  if (m.baseline && m.candidate) context.push(['Revisions', `${m.baseline} -> ${m.candidate}`]);
  else if (m.baseline) context.push(['Baseline', m.baseline]);
  else if (m.candidate) context.push(['Candidate', m.candidate]);
  if (context.length > 0) {
    lines.push('');
    for (const [label, value] of context) lines.push(`${`${label}:`.padEnd(14)}${value}`);
  }

  if (m.changes.length > 0) {
    lines.push('', summary.changed > 0 ? 'Top changes' : 'What happened', '');
    m.changes.forEach((change, i) => {
      const [first, second] = change.scenario ? [change.scenario, change.message] : [change.message, ''];
      lines.push(`${i + 1}. ${first}`);
      if (second) lines.push(`   ${second}`);
    });
    if (m.more > 0) lines.push('', `+${formatCount(m.more)} more in the run`);
  }

  lines.push(
    '',
    'Review the run:',
    m.runUrl,
    '',
    '-- ',
    reason(m),
    'Unsubscribe from run notifications:',
    m.unsubscribeUrl,
    '',
    'Parity is an x1991 Labs product',
  );
  return `${lines.join('\n')}\n`;
}

const defaultFixture: RunFailedProps = {
  projectName: 'shop-api',
  orgName: 'Northwind',
  runUrl: 'https://parity.x1991labs.com/northwind/shop-api/runs/run_01JD8Z4K7Q',
  repository: 'northwind/shop-api',
  pullRequest: 482,
  baselineRevision: '9f2c1e7ab04d5c6e8f1a2b3c4d5e6f708192a3b4',
  candidateRevision: 'c41d0a93e5b7f6a8d9c0b1a2f3e4d5c6b7a89012',
  summary: { total: 142, unchanged: 136, changed: 3, errors: 2, inconclusive: 1 },
  topChanges: [
    { scenario: 'GET /orders/{id} — cancelled order', message: 'Status changed from 200 to 404' },
    { scenario: 'POST /checkout — expired card', message: 'Field error.code changed from "card_expired" to "payment_failed"' },
    { scenario: 'GET /products?sort=price', message: 'Field items[].price changed type from number to string' },
  ],
  unsubscribeUrl: 'https://parity.x1991labs.com/notifications/unsubscribe?token=preview',
};

export const runFailed: TemplateDefinition<RunFailedProps> = {
  product: 'parity',
  build(props) {
    const m = prepare(props);
    return { subject: m.subject, element: <RunFailedEmail m={m} />, text: text(m) };
  },
  fixtures: {
    default: defaultFixture,
    'errors-only': {
      projectName: 'shop-api',
      orgName: 'Northwind',
      runUrl: 'https://parity.x1991labs.com/northwind/shop-api/runs/run_01JD9A2M3X',
      repository: 'northwind/shop-api',
      candidateRevision: 'c41d0a93e5b7f6a8d9c0b1a2f3e4d5c6b7a89012',
      summary: { total: 142, unchanged: 140, changed: 0, errors: 2, inconclusive: 0 },
      topChanges: [
        { scenario: 'POST /checkout — saved card', message: 'Candidate did not respond within 30 s' },
        { scenario: 'GET /inventory/{sku}', message: 'Connection refused by candidate at 10.0.4.17:8081' },
      ],
      unsubscribeUrl: 'https://parity.x1991labs.com/notifications/unsubscribe?token=preview',
    },
    'many-changes': {
      ...defaultFixture,
      projectName: 'payments-gateway-internal',
      pullRequest: 1290,
      summary: { total: 1204, unchanged: 1150, changed: 41, errors: 0, inconclusive: 13 },
      topChanges: Array.from({ length: 8 }, (_, i) => ({
        scenario: `GET /v2/accounts/{accountId}/statements/${2020 + i}/export?format=csv&include=pending`,
        message: 'Header content-disposition changed; body differs in 14 fields, first: rows[0].balance.amount',
      })),
    },
    minimal: {
      projectName: 'shop-api',
      orgName: 'Northwind',
      runUrl: 'https://parity.x1991labs.com/northwind/shop-api/runs/run_01JD9B7T5R',
      summary: { total: 12, unchanged: 11, changed: 0, errors: 0, inconclusive: 1 },
      topChanges: [],
      unsubscribeUrl: 'https://parity.x1991labs.com/notifications/unsubscribe?token=preview',
    },
  },
};
