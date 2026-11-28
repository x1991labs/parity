/**
 * What changed, most recent first. An entry describes what is in the repository
 * on its date; nothing here is a plan. Group work that landed together into one
 * entry rather than listing every change.
 */
export const CHANGELOG: Array<{ date: string; title: string; summary: string; items: string[] }> = [
  {
    date: '2026-11-28',
    title: 'Initial development release',
    summary: 'The first complete version of Parity, v0.1.0. It is pre-release: interfaces may change before 1.0.',
    items: [
      'Comparison engine and CLI, with scenarios from OpenAPI, YAML workflows and Postman',
      'Baseline replays that separate nondeterminism from real differences',
      'GitHub Action with job summaries and exit codes',
      'Hosted workspace with run history, review and usage limits',
      'Documentation and an interactive demo on real reports',
    ],
  },
];
