// Shared helpers of the exploration sweeps (the numbered reproductions are standalone and do not import this).
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary } from './local.mjs';

export const PARITY = parityBinary;

/** handler(method, pathname, query, bodyText) → undefined (404) | {status, headers, body(text or object)} | object */
export function serve(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      let out = handler(req.method, u.pathname, u.searchParams, Buffer.concat(chunks).toString('utf8'), req);
      if (out === undefined) out = { status: 404, body: { error: 'not found' } };
      if (out === null || typeof out !== 'object' || !('status' in out && 'body' in out)) out = { status: 200, body: out };
      const headers = { 'content-type': 'application/json', ...(out.headers ?? {}) };
      const text = typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
      res.writeHead(out.status, headers);
      res.end(out.raw ?? text);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}

export function cli(argv, cwd, extraEnv = {}) {
  const env = { ...process.env, NO_COLOR: '1', ...extraEnv };
  delete env.CI;
  return new Promise((resolve) => {
    const child = spawn(PARITY, argv, { cwd, env });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', (code) => resolve({ code, text }));
  });
}

export function fresh(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

export const readReport = (dir) => {
  try { return JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8')); } catch { return null; }
};

export function project(dir, baselineUrl, candidateUrl, paths, extra = '') {
  writeFileSync(path.join(dir, 'calls.yaml'), `requests:\n${paths.map((p, i) => (typeof p === 'string' ? `  - { name: r${i}, path: "${p}" }` : `  - ${JSON.stringify({ name: `r${i}`, ...p })}`)).join('\n')}\n`);
  writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\nenvironments:\n  baseline: { url: "${baselineUrl}" }\n  candidate: { url: "${candidateUrl}" }\nsources:\n  - requests: ./calls.yaml\n${extra}`);
}

export const outcomes = (report) => (report?.scenarios ?? []).map((s) => `${s.name}=${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.equivalence ? `(${s.equivalence})` : ''}`);
export const differences = (report) => (report?.scenarios ?? []).flatMap((s) => s.steps.flatMap((t) => t.differences.map((d) => `${s.name} ${d.kind} ${d.path} ${JSON.stringify(d.baseline)}/${JSON.stringify(d.candidate)}${d.unsettled ? ` unsettled:${d.unsettled}` : ''}${d.nondeterministic ? ' nondeterministic' : ''}`)));
export const mappings = (report) => (report?.identity?.mappings ?? []).map((m) => `${JSON.stringify(m.baseline)}->${JSON.stringify(m.candidate)} [${m.evidence}, applied ${m.applied}]`);
