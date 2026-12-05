// Shared helpers for the H6 review reproductions. Loopback only; nothing here touches the
// repository or any container.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from './local.mjs';

export const PARITY = parityBinary;
export const ROOT = scratchRoot;

/**
 * A small HTTP server. `answer(req)` gets { method, path, query, headers, cred } and returns
 * { status, body?, headers?, text? }. Every request is recorded in `seen`.
 */
export function serve(answer) {
  const seen = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const info = { method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, url: req.url };
      const out = answer(info) ?? { status: 404, body: { error: 'not found' } };
      seen.push({ method: req.method, url: req.url, path: u.pathname, authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null, headers: req.headers, status: out.status });
      const headers = { 'content-type': out.text !== undefined ? (out.type ?? 'text/html; charset=utf-8') : 'application/json', ...(out.headers ?? {}) };
      res.writeHead(out.status, headers);
      res.end(out.text !== undefined ? out.text : JSON.stringify(out.body ?? {}));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        seen,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
      }),
    ),
  );
}

export function fresh(name) {
  const dir = path.join(ROOT, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function write(dir, file, text) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}

export function parity(argv, cwd, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv, NO_COLOR: '1' };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  delete env.PARITY_CONFIG;
  delete env.PARITY_TOKEN;
  return new Promise((resolve) => {
    const child = spawn(PARITY, argv, { cwd, env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

export function report(dir) {
  const file = path.join(dir, '.parity', 'report.json');
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

/** One line per fact that decides H6 for a run. */
export function facts(r) {
  if (!r) return { report: null };
  return {
    stopped: Boolean(r.preflight),
    rejected: r.preflight?.rejected ?? [],
    credentials: r.credentials ? `${r.credentials.baseline}/${r.credentials.candidate}` : 'no check',
    check_requests: r.credentials?.requests ?? r.preflight?.probes?.length * 2 ?? null,
    probes: (r.credentials?.probes ?? r.preflight?.probes ?? []).map((p) => `${p.request}${p.with_credentials === false ? ' (no credentials)' : ''} -> ${p.baseline ?? '-'}/${p.candidate ?? '-'}`),
    summary_requests: r.summary?.requests,
    outcomes: Object.entries((r.scenarios ?? []).reduce((acc, s) => { const k = `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}`; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {})).map(([k, n]) => `${n} ${k}`).join(', '),
    exit_code: r.policy?.exit_code,
    verdict: r.policy?.verdict,
    message: r.credentials?.message ?? r.preflight?.message ?? null,
    warnings: r.policy?.warnings ?? [],
  };
}

export function show(title, f) {
  console.log(`\n== ${title}`);
  for (const [k, v] of Object.entries(f)) console.log(`   ${k}: ${Array.isArray(v) ? JSON.stringify(v) : v}`);
}
