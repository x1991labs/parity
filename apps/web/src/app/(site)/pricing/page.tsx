import type { Metadata } from 'next';
import Link from 'next/link';
import { JsonLd } from '@/components/site/json-ld';
import { BILLING_NOTE, FAQ, PLAN_ROWS, PLANNED, PLANS } from '@/components/site/pricing-data';
import { SITE } from '@/lib/site';

const DESCRIPTION = 'The Parity CLI is free. Pro adds hosted run history and review for $9.99 a month; Team pricing of $19.99 per seat is proposed. Billing is not live yet.';

export const metadata: Metadata = {
  title: 'Pricing',
  description: DESCRIPTION,
  alternates: { canonical: '/pricing' },
  openGraph: { type: 'website', url: '/pricing', title: `Pricing — ${SITE.name}`, description: DESCRIPTION },
};

export default function PricingPage() {
  return (
    <main className="p-page">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: FAQ.map((item) => ({ '@type': 'Question', name: item.question, acceptedAnswer: { '@type': 'Answer', text: item.answer } })),
        }}
      />
      <div className="p-wrap">
        <h1 className="p-title">Pricing</h1>
        <p className="p-lede">The CLI is free. Paid plans add a hosted place to keep runs and review them.</p>
        <p role="note" className="pr-notice">
          <strong>Billing is not live.</strong> {BILLING_NOTE.replace('Billing is not live yet — it', 'It')}
        </p>

        <div className="pr-table-wrap">
          <table className="pr-table">
            <thead>
              <tr>
                <td />
                {PLANS.map((plan) => (
                  <th key={plan.id} scope="col">
                    <span className="pr-name">
                      {plan.name}
                      {plan.proposed ? <small>Proposed</small> : null}
                    </span>
                    <span className="pr-price">
                      <b>{plan.price}</b>
                      <small>{plan.unit}</small>
                    </span>
                    <span className="pr-summary">{plan.summary}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PLAN_ROWS.map((row) => (
                <tr key={row.label}>
                  <th scope="row">{row.label}</th>
                  {row.values.map((value, index) => (
                    <td key={index} className={value === '—' ? 'is-none' : undefined}>
                      {value === '—' ? <span aria-label="Not included">—</span> : value}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="pr-stack">
          {PLANS.map((plan, index) => (
            <section key={plan.id} aria-label={plan.name}>
              <span className="pr-name">
                {plan.name}
                {plan.proposed ? <small>Proposed</small> : null}
              </span>
              <span className="pr-price">
                <b>{plan.price}</b>
                <small>{plan.unit}</small>
              </span>
              <dl>
                {PLAN_ROWS.filter((row) => row.values[index] !== '—').map((row) => (
                  <div key={row.label}>
                    <dt>{row.label}</dt>
                    <dd>{row.values[index]}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>

        <p className="pr-planned">{PLANNED}</p>

        <section aria-labelledby="faq-title" className="p-rule pr-faq">
          <h2 id="faq-title" className="p-h2">
            Questions
          </h2>
          <dl>
            {FAQ.map((item) => (
              <div key={item.question}>
                <dt>{item.question}</dt>
                <dd>{item.answer}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </main>
  );
}
