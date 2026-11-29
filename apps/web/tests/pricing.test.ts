/**
 * The public price list against the entitlement definitions.
 *
 * `src/components/site/pricing-data.ts` is what the landing page, the pricing page and the
 * structured data show. `src/server/entitlements.ts` is what the server grants. The price list
 * says of itself that every row is something the product does; this file holds it to that:
 * every cell is derived again from the definitions and compared with what is shown.
 *
 * Where the two are known to disagree and the answer is the owner's to give, the disagreement
 * is listed below with both sides written out. A listed exception must still be a disagreement
 * (when it is settled, remove it here in the same change), and a disagreement that is not
 * listed fails. This file changes no copy and decides nothing.
 */
import { describe, expect, test } from 'vitest';
import { PLAN_ROWS, PLANNED, PLANS as SHOWN_PLANS } from '../src/components/site/pricing-data.ts';
import {
  CAPABILITIES,
  MANAGED_LIMIT_NAMES,
  NAMED_ENTITLEMENTS,
  PLAN_DEFINITIONS,
  PLANS,
  QUOTA_NAMES,
  can,
  limitsFor,
  type Capability,
  type Plan,
} from '../src/server/entitlements.ts';

/** The columns of the table, in the order `values` lists them. */
const COLUMNS = ['free', 'pro', 'team'] as const satisfies readonly Plan[];
type Cells = [string, string, string];
const perPlan = (cell: (plan: Plan) => string): Cells => COLUMNS.map(cell) as Cells;
const included = (capability: Capability): Cells => perPlan((plan) => (can(plan, capability) ? 'Included' : '—'));

/**
 * For every row of the table: which definitions it stands for, and what those definitions say
 * in the table's own words. A row with no entry here fails, and so does an entry with no row.
 */
const ROWS: Record<string, { stands_for: string[]; defined: () => Cells }> = {
  'Local and CI comparisons, every report format': {
    // The CLI is never withheld from anyone. What the definitions add is a time limit on CI for a plan.
    stands_for: ['limit:ci_trial_days'],
    defined: () => perPlan((plan) => (limitsFor(plan).ci_trial_days === null ? 'Included' : `CI for ${limitsFor(plan).ci_trial_days} days`)),
  },
  'Hosted projects': {
    stands_for: ['limit:max_projects'],
    defined: () => perPlan((plan) => (limitsFor(plan).max_projects === null ? 'Unlimited' : String(limitsFor(plan).max_projects))),
  },
  'Run history': {
    stands_for: ['limit:default_retention_days', 'limit:max_retention_days', 'capability:configurable_retention'],
    defined: () =>
      perPlan((plan) => {
        const { default_retention_days: usual, max_retention_days: most } = limitsFor(plan);
        return can(plan, 'configurable_retention') && most > usual ? `${usual} days, up to ${most}` : `${usual} days`;
      }),
  },
  Review: {
    stands_for: ['capability:review', 'capability:review_by_members'],
    defined: () => perPlan((plan) => (!can(plan, 'review') ? 'Read-only' : can(plan, 'review_by_members') ? 'Every member classifies' : 'Admins classify')),
  },
  'Per-person roles': { stands_for: ['capability:team_members'], defined: () => included('team_members') },
  'Organisation default policies': { stands_for: ['capability:org_default_policy'], defined: () => included('org_default_policy') },
  'Audit log': { stands_for: ['capability:audit_log'], defined: () => included('audit_log') },
  'Email when a run fails': { stands_for: ['capability:run_notifications'], defined: () => included('run_notifications') },
};

/**
 * KNOWN EXCEPTIONS, cell by cell, in the order of the table. Each awaits the owner; none is
 * to be "fixed" from here by editing the copy (the design is frozen) or the definitions.
 */
const KNOWN_EXCEPTIONS: { row: string; plan: Plan; shown: string; defined: string }[] = [
  // AWAITS THE OWNER (open decision 1: what the "CI integration" of the plan definitions gates).
  // The definitions give Free a 14-day CI trial (`ci_trial_days: 14`, which nothing enforces);
  // the price list, the Free summary ("The CLI, locally and in CI.") and the binary licence
  // say CI is simply included.
  { row: 'Local and CI comparisons, every report format', plan: 'free', shown: 'Included', defined: 'CI for 14 days' },
  // AWAITS THE OWNER (a copy exception to the design freeze). The server grants the failed-run
  // email to Pro as well as Team (`run_notifications` in PRO_CAPABILITIES, tested in
  // entitlements.test.ts: "notifications are Pro and Team, not Free"); the price list still
  // shows it as Team only, as does the project settings page ("Part of the Team plan.").
  { row: 'Email when a run fails', plan: 'pro', shown: '—', defined: 'Included' },
];

/**
 * Definitions that no row of the table stands for, each with the reason. A capability or a
 * limit added to entitlements.ts must be given a row or be listed here, by a person.
 */
const NOT_ON_THE_PRICE_LIST: Record<string, string> = {
  'capability:ingest': 'Every plan has it, so there is nothing to tell the plans apart by.',
  // AWAITS THE OWNER: declared, returned to the interface and never checked by the server, so
  // it separates nothing yet. The table shows what it would mean under "Review".
  'capability:full_workspace': 'Declared and never enforced.',
  // AWAITS THE OWNER: Pro and Team hold the capability and a provisional rate exists, but no
  // executor is provisioned and the deployment gate is shut. The page says it is planned and
  // that "its pricing is not set" (PLANNED), which the provisional rate no longer quite matches.
  'capability:managed_execution': 'Built, switched off, shown as planned.',
  // AWAITS THE OWNER (seat rules and the Team price): `max_seats` is 1 for Pro and for Free
  // and nothing enforces it; the table has no row about how many people a plan allows.
  'limit:max_seats': 'Not enforced; the seat rules are undecided.',
};

const definedBy = (id: string) => NAMED_ENTITLEMENTS.find((entitlement) => entitlement.id === id)!;

describe('the public price list mirrors the entitlement definitions', () => {
  test('the three plans, their names and their prices are the ones the server defines', () => {
    expect(SHOWN_PLANS.map((plan) => plan.id)).toEqual([...PLANS]);
    expect([...COLUMNS]).toEqual([...PLANS]);
    const unit = { month: 'per month', seat_month: 'per seat, per month' } as const;
    for (const shown of SHOWN_PLANS) {
      const { name, price } = PLAN_DEFINITIONS[shown.id];
      expect(shown.name, shown.id).toBe(name);
      expect(shown.amount, shown.id).toBe(String(price.amount_usd));
      expect(shown.price, shown.id).toBe(`$${price.amount_usd}`);
      if (price.per !== null) expect(shown.unit, shown.id).toBe(unit[price.per]);
      // "Proposed" is shown exactly where the server says the price is not final.
      expect(shown.proposed === true, shown.id).toBe(price.proposed === true);
    }
  });

  test('every row is derived from the definitions, and every derivation has a row', () => {
    expect(PLAN_ROWS.map((row) => row.label).sort()).toEqual(Object.keys(ROWS).sort());
    for (const row of PLAN_ROWS) expect(row.values, row.label).toHaveLength(COLUMNS.length);
  });

  test('every cell says what the definitions say, except the listed exceptions, which are still exceptions', () => {
    const disagreements: typeof KNOWN_EXCEPTIONS = [];
    for (const row of PLAN_ROWS) {
      const defined = ROWS[row.label]!.defined();
      COLUMNS.forEach((plan, column) => {
        if (row.values[column] !== defined[column]) disagreements.push({ row: row.label, plan, shown: row.values[column]!, defined: defined[column]! });
      });
    }
    // More here than is listed: the price list and the definitions have drifted apart. Change
    // whichever is wrong, or, if that is the owner's call, list it above and say what it awaits.
    // Fewer: an exception has been settled; remove it from the list.
    expect(disagreements).toEqual(KNOWN_EXCEPTIONS);
  });

  test('every capability and every limit has a row or a stated reason for having none', () => {
    const defined = [...CAPABILITIES.map((capability) => `capability:${capability}`), ...Object.keys(PLAN_DEFINITIONS.free.limits).map((limit) => `limit:${limit}`)].sort();
    const shown = Object.values(ROWS).flatMap((row) => row.stands_for);
    const accounted = [...shown, ...Object.keys(NOT_ON_THE_PRICE_LIST)];
    expect(new Set(accounted).size, 'listed twice').toBe(accounted.length);
    expect(accounted.sort()).toEqual(defined);
    // Usage quotas and managed execution limits are safeguards, not selling points, and are
    // not on the price list. A new one is to be decided on, not forgotten.
    expect([...QUOTA_NAMES]).toEqual(['runs_per_day', 'runs_per_month', 'storage_bytes', 'scenarios_stored', 'tokens_per_project', 'emails_per_day']);
    expect([...MANAGED_LIMIT_NAMES]).toEqual(['default_spend_limit_micro_usd', 'max_spend_limit_micro_usd', 'max_run_seconds']);
  });

  test('what is left off the price list is still as it was when it was left off', () => {
    // Nothing to tell the plans apart by.
    expect(included('ingest')).toEqual(['Included', 'Included', 'Included']);
    // Granted to Pro and Team in the definitions; not on the list.
    expect(included('full_workspace')).toEqual(['—', 'Included', 'Included']);
    expect(included('managed_execution')).toEqual(['—', 'Included', 'Included']);
    // Managed execution is shown as planned for as long as nothing can run. When it is released
    // (`implemented` becomes true) this fails, and the price list has to say what it costs.
    expect(definedBy('managed_execution').implemented).toBe(false);
    expect(PLANNED).toMatch(/is planned/);
    expect(PLANNED).toMatch(/not available/);
    expect(PLAN_ROWS.some((row) => /managed|cloud execution/i.test(row.label))).toBe(false);
    // Seats: defined, not enforced, not shown. When either changes, the table needs a row.
    expect(perPlan((plan) => String(limitsFor(plan).max_seats))).toEqual(['1', '1', 'null']);
    expect(definedBy('single_user').implemented).toBe(false);
    expect(definedBy('shared_workspaces').implemented).toBe(false);
    // The CI trial of the first exception: defined, not enforced.
    expect(definedBy('ci_trial').implemented).toBe(false);
  });
});
