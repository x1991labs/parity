// Running an engine binary the way a user's shell would, and reading what it wrote.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FIXTURE_SEQUENCE_HEADER } from './server.mjs';

/**
 * Runs `binary args` in `cwd`. The child gets a path, a home of its own, NO_COLOR and `extra`,
 * and nothing else: not CI (it changes what the command line does), not a token, not a proxy.
 */
export function execute(binary, args, cwd, { home, extra = {}, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(binary, args, { cwd, env: { PATH: process.env.PATH ?? '', HOME: home ?? cwd, NO_COLOR: '1', ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (error) => { clearTimeout(timer); resolve({ args, code: null, failed: error.message, stdout, stderr, ms: Math.round(performance.now() - started), timedOut }); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ args, code, signal, stdout, stderr, ms: Math.round(performance.now() - started), timedOut }); });
  });
}

/** What the loopback address running out of ports looks like in anything the engine prints or writes. */
export const STARVED = /os error 49|Can't assign requested address|EADDRNOTAVAIL/;

export function readReport(dir) {
  try {
    const text = readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8');
    return { text, report: JSON.parse(text) };
  } catch {
    return { text: '', report: null };
  }
}

const addressOf = (url) => {
  try { const u = new URL(url); return { path: u.pathname, query: u.search }; } catch { return { path: String(url ?? ''), query: '' }; }
};

function fixtureSequence(headers) {
  const match = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === FIXTURE_SEQUENCE_HEADER);
  const value = match?.[1];
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) return null;
  const sequence = Number(value);
  return Number.isSafeInteger(sequence) ? sequence : null;
}

/** `unchanged`, `inconclusive:rule_needed`, ...: the string the evaluation rig compares between runs. */
export const outcomeString = (s) => `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`;

/** A report cut down to what the properties read. */
export function digest(report) {
  if (!report) return null;
  const scenarios = (report.scenarios ?? []).map((s) => {
    const requests = [];
    const differences = [];
    for (const [stepIndex, step] of (s.steps ?? []).entries()) {
      for (const side of ['baseline', 'candidate']) {
        const request = step[side]?.request;
        if (!request) continue;
        const response = step[side].response;
        requests.push({ side, step: stepIndex, phase: step.phase, compared: step.compared !== false, outcome: step.outcome, method: request.method, ...addressOf(request.url), status: response?.status ?? null, sequence: fixtureSequence(response?.headers), written: request.written ?? null, resolved: (request.resolved ?? []).length > 0 });
      }
      // Where the difference was found: the request of its step, as the baseline was asked, and the address the candidate was asked at.
      const asked = step.baseline?.request ?? step.candidate?.request;
      const at = asked ? { method: asked.method, path: addressOf(asked.url).path, candidate: step.candidate?.request ? addressOf(step.candidate.request.url).path : null } : null;
      for (const d of step.differences ?? []) {
        if (differences.length >= 60) break;
        differences.push({ path: d.path ?? '', kind: d.kind ?? '', location: d.location ?? '', unsettled: d.unsettled ?? (d.unresolved_identity ? 'identity' : null), varies: Boolean(d.nondeterministic || d.candidate_varies), proposal: Boolean(d.proposal), at });
      }
    }
    return { id: s.id, name: s.name, outcome: s.outcome, reason: s.reason_code ?? null, string: outcomeString(s), matched: s.matched ?? null, equivalence: s.equivalence ?? null, source: s.source?.kind ?? null, operation: s.source?.operation ?? null, requests, differences };
  });
  return {
    scenarios,
    summary: report.summary ?? null,
    verdict: report.policy?.verdict ?? null,
    violations: report.policy?.violations ?? [],
    stopped: report.preflight ? { rejected: report.preflight.rejected ?? [], probes: (report.preflight.probes ?? []).length } : null,
    credentials: report.credentials ? { baseline: report.credentials.baseline, candidate: report.credentials.candidate, probes: (report.credentials.probes ?? []).map((p) => p.request), requests: report.credentials.requests ?? null } : null,
    state: report.state?.status ?? null,
    suggestions: (report.suggestions ?? []).map((s) => s.rule?.id).filter(Boolean),
    rules: (report.rules ?? []).map((r) => r.id),
  };
}
