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
  proposed?: boolean;
}

export const PLANS: Plan[] = [
  { id: 'free', name: 'Free', price: '$0', amount: '0', unit: 'no account required', summary: 'The CLI, locally and in CI.' },
  { id: 'pro', name: 'Pro', price: '$9.99', amount: '9.99', unit: 'per month', summary: 'Hosted run history and review.' },
  { id: 'team', name: 'Team', price: '$19.99', amount: '19.99', unit: 'per seat, per month', summary: 'Review shared across a team.', proposed: true },
];

/**
 * What each plan includes, in plan order. Every row is something the product
 * does today (see server/entitlements.ts); planned work is listed separately.
 */
export const PLAN_ROWS: Array<{ label: string; values: [string, string, string] }> = [
  { label: 'Local and CI comparisons, every report format', values: ['Included', 'Included', 'Included'] },
  { label: 'Hosted projects', values: ['1', 'Unlimited', 'Unlimited'] },
  { label: 'Run history', values: ['7 days', '90 days, up to 365', '90 days, up to 365'] },
  { label: 'Review', values: ['Read-only', 'Admins classify', 'Every member classifies'] },
  { label: 'Per-person roles', values: ['—', '—', 'Included'] },
  { label: 'Organisation default policies', values: ['—', '—', 'Included'] },
  { label: 'Audit log', values: ['—', '—', 'Included'] },
  { label: 'Email when a run fails', values: ['—', '—', 'Included'] },
];

export const PLANNED = 'Managed cloud execution, where Parity runs the comparison for you, is planned. It is not available and its pricing is not set.';

export const BILLING_NOTE = 'Billing is not live yet — it runs in test mode only, and nobody is charged. Prices may change before launch.';

export const FAQ: Array<{ question: string; answer: string }> = [
  {
    question: 'Does my API traffic go to you?',
    answer:
      'Not today. Comparisons run on your machine or your CI runner, and the hosted workspace never receives credentials for, or network access to, your APIs. A report you choose to upload is redacted on your side first. Managed cloud execution is planned and will be opt-in.',
  },
  {
    question: 'Do I need an account?',
    answer: 'Not for the CLI or any local report. An account is only needed for the hosted workspace.',
  },
  {
    question: 'What counts as a seat?',
    answer: 'One person who is a member of a Team workspace. CI runners and project tokens are not seats.',
  },
  {
    question: 'Is Parity open source?',
    answer: 'No. Parity is proprietary software. The CLI is free to use; the hosted workspace is the paid product. Self-hosting the workspace is not offered.',
  },
];
