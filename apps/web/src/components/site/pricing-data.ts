// One source for the pricing shown on the landing page, the pricing page and
// in structured data, so the three can never disagree.

export interface Plan {
  id: 'free' | 'pro' | 'team';
  name: string;
  price: string;
  /** Numeric price for structured data. */
  amount: string;
  unit: string;
  summary: string;
  note?: string;
  proposed?: boolean;
  features: string[];
  cta: { label: string; href: string };
}

export const PLANS: Plan[] = [
  {
    id: 'free',
    name: 'Free',
    price: '$0',
    amount: '0',
    unit: 'no account required',
    summary: 'The CLI and everything it does on your machine and in CI.',
    features: ['Local CLI and local comparisons', 'Scenario generation from OpenAPI', 'CI integration through the GitHub Action', 'Local reports: JSON, HTML, JUnit and Markdown'],
    note: 'A free hosted workspace exists for evaluation: 1 project, 7-day history, read-only.',
    cta: { label: 'Read the quickstart', href: '/docs/quickstart' },
  },
  {
    id: 'pro',
    name: 'Pro',
    price: '$9.99',
    amount: '9.99',
    unit: 'per month',
    summary: 'A hosted place to keep runs and review what changed.',
    features: ['Hosted run history (90 days by default)', 'The interactive comparison workspace', 'Saved projects', 'Historical behavioural analysis', 'Review classification'],
    cta: { label: 'Try the demo workspace', href: '/demo' },
  },
  {
    id: 'team',
    name: 'Team',
    price: '$19.99',
    amount: '19.99',
    unit: 'per seat, per month',
    summary: 'Shared review for teams that gate releases on behaviour.',
    proposed: true,
    features: ['Shared workspaces', 'Approval workflows', 'Organisation policies', 'Audit history', 'Team permissions', 'Run notification emails'],
    cta: { label: 'Try the demo workspace', href: '/demo' },
  },
];

export const BILLING_NOTE = 'Billing is not live yet — it runs in test mode only, and nobody is charged. Prices may change before launch. The engine and CLI are open source under Apache-2.0 and stay free.';

export const FAQ: Array<{ question: string; answer: string }> = [
  {
    question: 'Does my API traffic go to you?',
    answer:
      'No. Parity runs on your machine or your CI runner and sends requests directly to the two environments you point it at. The hosted workspace never receives credentials for, or network access to, your APIs. If you choose to upload a report, it is redacted on your side first: sensitive headers, sensitive JSON fields and the literal values of your secrets are removed before anything is written or sent.',
  },
  {
    question: 'Do I need an account?',
    answer: 'No. The CLI, the GitHub Action and every local report format work without an account and without contacting the hosted service. An account is only needed for the hosted workspace.',
  },
  {
    question: 'What counts as a seat?',
    answer: 'A seat is one person who is a member of a Team workspace. CI runners and project tokens are not seats, and neither are people who only read the reports your CI job attaches to a pull request.',
  },
  {
    question: 'Can I self-host the workspace?',
    answer: 'Not yet. Self-hosting the workspace is not offered today. The CLI writes a self-contained HTML report, so you can review a run without any hosted service at all.',
  },
  {
    question: 'Is billing live?',
    answer: 'No. Billing runs in test mode only and nobody is charged. The Pro price and the proposed Team price may change before launch.',
  },
  {
    question: 'What happens to uploaded runs when history expires?',
    answer: 'Runs older than the retention period of the plan are deleted from the hosted workspace. The JSON report your CLI wrote stays wherever you keep it.',
  },
];
