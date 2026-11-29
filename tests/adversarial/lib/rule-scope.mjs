// Helpers of the two verification probes of F21. Loopback servers on ephemeral ports, scratch in a directory of its own.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parityBinary, scratchRoot } from './local.mjs';

export const PARITY = parityBinary;
export const BASE = scratchRoot;
const servers = [];

/** handler(method, pathname, body, req) -> { status?, json } | undefined (404) */
export function serve(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null; } catch {}
      const out = handler(req.method, req.url.split('?')[0], body, req);
      res.writeHead(out ? out.status ?? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out ? out.json : { error: 'not found' }));
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}` })));
}
export function closeAll() { for (const s of servers) { s.close(); s.closeAllConnections?.(); } }

export function parity(args, cwd) {
  const env = { PATH: process.env.PATH, HOME: path.join(BASE, 'home'), NO_COLOR: '1', TERM: 'dumb' }; // CI deliberately not passed
  return new Promise((resolve) => {
    const child = spawn(PARITY, args, { cwd, env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => resolve({ status, out }));
  });
}
export function fresh(name) {
  const dir = path.join(BASE, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}
export const put = (dir, file, text) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };
export const reportOf = (dir) => JSON.parse(readFileSync(path.join(dir, '.parity', 'report.json'), 'utf8'));
export async function compare(dir, extra = []) {
  const run = await parity(['compare', '--quiet', ...extra], dir);
  let report = null;
  try { report = reportOf(dir); } catch {}
  return { exit: run.status, out: run.out, report };
}
export const verdict = (s) => `${s.outcome}${s.reason_code ? `:${s.reason_code}` : ''}${s.equivalence ? ` (${s.equivalence})` : ''}`;
export const rows = (r) => r.scenarios.map((s) => `${s.name}: ${verdict(s)}`);
export const proposals = (r) => (r.suggestions ?? []).map((s) => `${s.rule.id} ${s.rule.kind} \`${s.rule.operation}\` ${s.rule.path ?? ''} <- ${JSON.stringify(s.scenarios)}`);
export const diffs = (s) => s.steps.flatMap((st) => st.differences.map((d) => `[step ${st.id} "${st.name}"] ${d.kind} ${d.path}${d.unsettled ? ` unsettled:${d.unsettled}` : ''}${d.proposal ? ` proposal:${d.proposal}` : ''}`));
