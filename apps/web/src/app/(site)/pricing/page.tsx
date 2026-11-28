import type { Metadata } from 'next';
import Link from 'next/link';
import { buttonClass } from '@x1991/ui';
import { JsonLd } from '@/components/site/json-ld';
import { BILLING_NOTE, FAQ, PLANS } from '@/components/site/pricing-data';
import { SITE } from '@/lib/site';

const DESCRIPTION = 'The Parity CLI is free and open source. Pro adds hosted run history and the comparison workspace for $9.99 a month; Team pricing of $19.99 per seat is proposed. Billing is not live yet.';

export const metadata: Metadata = {
  title: 'Pricing',
  description: DESCRIPTION,
  alternates: { canonical: '/pricing' },
  openGraph: { type: 'website', url: '/pricing', title: `Pricing — ${SITE.name}`, description: DESCRIPTION },
};

const ROWS: Array<{ label: string; values: [string, string, string] }> = [
  { label: 'CLI, local comparisons, scenario generation', values: ['Included', 'Included', 'Included'] },
  { label: 'GitHub Action and local reports', values: ['Included', 'Included', 'Included'] },
  { label: 'Account required', values: ['No', 'Yes', 'Yes'] },
  { label: 'Hosted projects', values: ['1 (evaluation)', 'Unlimited', 'Unlimited'] },
  { label: 'Hosted run history', values: ['7 days', '90 days by default, up to 365', '90 days by default, up to 365'] },
  { label: 'Comparison workspace', values: ['Read-only', 'Full', 'Full'] },
  { label: 'Review classification', values: ['—', 'Workspace admins', 'Any member'] },
  { label: 'Organisation policies, audit history, team permissions', values: ['—', '—', 'Included'] },
  { label: 'Run notification emails', values: ['—', '—', 'Included'] },
];

export default function PricingPage() {
  return (
    <main className="mx-auto max-w-[1120px] px-5 pb-20 pt-14 md:pt-20">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: FAQ.map((item) => ({ '@type': 'Question', name: item.question, acceptedAnswer: { '@type': 'Answer', text: item.answer } })),
        }}
      />
      <header className="max-w-[640px]">
        <h1 className="text-[32px] font-semibold leading-tight tracking-[-0.03em] text-fg md:text-[40px]">Pricing</h1>
        <p className="mt-4 text-[16px] leading-relaxed text-fg-2">The CLI does the comparing and it is free. The paid plans are for a hosted place to keep runs and review them with other people.</p>
      </header>

      <p role="note" className="mt-8 flex gap-3 rounded-[8px] border border-line bg-surface px-4 py-3 text-[13.5px] leading-relaxed text-fg-2">
        <span aria-hidden className="mt-[7px] h-[7px] w-[7px] shrink-0 rounded-full" style={{ boxShadow: 'inset 0 0 0 1.5px var(--x-warn)' }} />
        <span>
          <strong className="font-medium text-fg">Billing is not live.</strong> {BILLING_NOTE.replace('Billing is not live yet — it', 'It')}
        </span>
      </p>

      <div className="mt-8 grid overflow-hidden rounded-[8px] border border-line md:grid-cols-3">
        {PLANS.map((plan) => (
          <section key={plan.id} aria-labelledby={`plan-${plan.id}`} className="flex flex-col border-t border-line p-6 first:border-t-0 md:border-l md:border-t-0 md:first:border-l-0">
            <h2 id={`plan-${plan.id}`} className="flex items-center gap-2 text-[14px] font-medium text-fg">
              {plan.name}
              {plan.proposed ? <span className="rounded-[4px] border border-line px-1.5 py-px text-[11px] font-normal text-fg-2">Proposed pricing</span> : null}
            </h2>
            <p className="mt-4 flex items-baseline gap-2">
              <span className="tabular text-[32px] font-semibold leading-none tracking-[-0.03em] text-fg">{plan.price}</span>
              <span className="text-[13px] text-fg-3">{plan.unit}</span>
            </p>
            <p className="mt-3 text-[14px] leading-relaxed text-fg-2">{plan.summary}</p>
            <ul className="mt-5 space-y-2 border-t border-line pt-5 text-[13.5px] leading-snug text-fg-2">
              {plan.id !== 'free' ? <li className="text-fg-3">Everything in {plan.id === 'pro' ? 'Free' : 'Pro'}, and:</li> : null}
              {plan.features.map((feature) => (
                <li key={feature} className="flex gap-2.5">
                  <span aria-hidden className="mt-[9px] h-px w-2 shrink-0 bg-fg-3" />
                  {feature}
                </li>
              ))}
            </ul>
            {plan.note ? <p className="mt-4 text-[12.5px] leading-relaxed text-fg-3">{plan.note}</p> : null}
            <div className="mt-auto pt-6">
              <Link href={plan.cta.href} className={buttonClass(plan.id === 'free' ? 'primary' : 'secondary', 'md', 'w-full')}>
                {plan.cta.label}
              </Link>
            </div>
          </section>
        ))}
      </div>

      <section aria-labelledby="compare-title" className="mt-16">
        <h2 id="compare-title" className="text-[18px] font-semibold tracking-[-0.015em] text-fg">
          What each plan includes
        </h2>
        <div className="mt-4 overflow-x-auto" tabIndex={0} role="region" aria-label="Plan comparison">
          <table className="w-full min-w-[640px] border-collapse text-left text-[13.5px]">
            <thead>
              <tr className="border-b border-line-strong text-fg">
                <th scope="col" className="w-[40%] py-2 pr-4 font-medium">
                  <span className="sr-only">Feature</span>
                </th>
                {PLANS.map((plan) => (
                  <th key={plan.id} scope="col" className="py-2 pr-4 font-medium">
                    {plan.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ROWS.map((row) => (
                <tr key={row.label} className="border-b border-line">
                  <th scope="row" className="py-2.5 pr-4 font-normal text-fg">
                    {row.label}
                  </th>
                  {row.values.map((value, index) => (
                    <td key={index} className={value === '—' ? 'py-2.5 pr-4 text-fg-3' : 'py-2.5 pr-4 text-fg-2'}>
                      {value}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-[12.5px] leading-relaxed text-fg-3">
          The hosted workspace only stores what the CLI uploads: redacted reports. See{' '}
          <Link href="/docs/hosted-workspace" className="x-link">
            the hosted workspace
          </Link>{' '}
          and{' '}
          <Link href="/docs/security" className="x-link">
            security and data handling
          </Link>
          .
        </p>
      </section>

      <section aria-labelledby="faq-title" className="mt-16 grid gap-x-12 gap-y-6 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <h2 id="faq-title" className="text-[18px] font-semibold tracking-[-0.015em] text-fg">
          Questions
        </h2>
        <dl className="border-t border-line">
          {FAQ.map((item) => (
            <div key={item.question} className="border-b border-line py-5">
              <dt className="text-[14.5px] font-medium text-fg">{item.question}</dt>
              <dd className="mt-2 text-[14px] leading-relaxed text-fg-2">{item.answer}</dd>
            </div>
          ))}
        </dl>
      </section>
    </main>
  );
}
