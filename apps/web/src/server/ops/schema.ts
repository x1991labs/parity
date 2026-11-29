/**
 * The migrations this build needs to find recorded in the database, in order.
 *
 * A Worker cannot read `supabase/migrations/` at run time, so the list lives
 * in code. tests/operations.test.ts fails when it and the directory disagree:
 * add the file name here in the same change that adds the migration.
 */
export const EXPECTED_MIGRATIONS = [
  '20261128170000_x1991_platform',
  '20261128170100_parity_product',
  '20261128180000_parity_usage_quotas',
  '20261128190000_parity_run_coverage',
  '20261128200000_x1991_usage_ledger',
  '20261128210000_parity_managed_execution',
  '20261129000000_parity_managed_probes',
  '20261129010000_parity_managed_credential_check',
] as const;
