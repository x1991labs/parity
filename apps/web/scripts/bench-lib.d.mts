/** Types for bench-lib.mjs (plain JavaScript so the cf-* scripts can import it without a TypeScript loader). */
export interface SyntheticReport {
  run: { id: string };
  scenarios: unknown[];
  [key: string]: unknown;
}
export function syntheticReport(targetBytes: number, runId?: string): SyntheticReport;
export function median(values: number[]): number;
export const MB: number;
