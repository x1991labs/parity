import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { JsonLd } from '@/components/site/json-ld';
import { PLANS } from '@/components/site/pricing-data';
import { ReviewVisual, RunsVisual, RunVisual, TerminalVisual, WorkflowVisual } from '@/components/site/product-visuals';
import { CHANGELOG } from '@/lib/changelog';
import { SITE } from '@/lib/site';
import './landing.css';

export const metadata: Metadata = {
  title: { absolute: `${SITE.name} — ${SITE.tagline}` },
  description: SITE.description,
  alternates: { canonical: '/' },
  openGraph: { type: 'website', url: '/', title: `${SITE.name} — ${SITE.tagline}`, description: SITE.description },
};

const PRINCIPLES: Array<[string, string]> = [
  ['Deterministic', 'No model decides a result. The same API description and seed give the same scenarios and the same verdict.'],
  ['Checkable', 'Every difference is reported with its path and both values, so you can confirm it by hand.'],
  ['Redacted', 'Credentials and sensitive fields are removed before a report is written or uploaded.'],
];

function Feature({ id, title, children, note, visual, layout }: { id: string; title: string; children: ReactNode; note?: ReactNode; visual: ReactNode; layout?: 'left' | 'right' }) {
  return (
    <section className="lp-feature" aria-labelledby={id}>
      <div className="p-wrap">
        <div className="lp-feature-head">
          <h2 id={id}>{title}</h2>
          <div>
            <p>{children}</p>
            {note ? <p className="lp-note">{note}</p> : null}
          </div>
        </div>
        <div className={`lp-feature-visual${layout ? ` is-${layout}` : ''}`}>{visual}</div>
      </div>
    </section>
  );
}

const formatDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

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
    <main className="lp">
      <JsonLd data={structured} />

      <section className="lp-hero">
        <div className="p-wrap">
          <h1>{SITE.tagline}</h1>
          <p>{SITE.description}</p>
          <Link href="/demo" className="p-textlink">
            Explore the demo
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M3.5 8h9M8.5 4l4 4-4 4" />
            </svg>
          </Link>
        </div>
        <div className="p-wrap lp-hero-visual">
          <RunVisual />
        </div>
      </section>

      <section className="lp-philosophy" aria-labelledby="philosophy">
        <div className="p-wrap">
          <h2 id="philosophy">
            Tests check what you thought to check. Parity sends the same requests to the version you trust and the version under review, and shows where their behaviour differs.
          </h2>
          <dl>
            {PRINCIPLES.map(([term, text]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <Feature id="f-state" title="Follow state across requests" visual={<WorkflowVisual />}>
        Workflows create a resource, carry its identifier forward and read it back. Each version keeps its own variables, so generated identifiers are matched instead of flagged.
      </Feature>

      <Feature id="f-outcomes" title="Tell a regression from an outage" visual={<RunsVisual />} layout="right">
        A changed behaviour, an unreachable environment and an inconclusive comparison are separate outcomes, each with its own policy and exit code.
      </Feature>

      <Feature id="f-review" title="Review changes before merging" visual={<ReviewVisual />} layout="left" note="The hosted workspace is pre-release.">
        Classify each difference as a regression, intentional or nondeterministic, and see what is still unreviewed.
      </Feature>

      <Feature id="f-ci" title="Run it where you work" visual={<TerminalVisual />} layout="right" note="Available today in the terminal and in CI. The GitHub Action is pre-release; managed cloud execution is planned.">
        One command compares two running versions, and its exit code lets a pipeline block the merge.
      </Feature>

      <section className="lp-changelog" aria-labelledby="changelog">
        <div className="p-wrap">
          <h2 id="changelog">Changelog</h2>
          <ol>
            {CHANGELOG.map((entry) => (
              <li key={entry.title}>
                <time dateTime={entry.date}>{formatDate(entry.date)}</time>
                <div>
                  <h3>{entry.title}</h3>
                  <p>{entry.summary}</p>
                  <ul>
                    {entry.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="lp-close" aria-labelledby="close">
        <div className="p-wrap">
          <h2 id="close">Read a real report.</h2>
          <Link href="/demo" className="p-btn p-btn-lg p-btn-primary">
            Explore the demo
          </Link>
        </div>
      </section>
    </main>
  );
}
