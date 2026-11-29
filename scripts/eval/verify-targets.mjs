#!/usr/bin/env node
// Checks the acceptance targets WITHOUT Parity: nothing here runs the engine, so running this
// does not expose an application to it.
//
//   PARITY_TEST_DOCKER_DNS=1.1.1.1 node scripts/eval/verify-targets.mjs [--round 2] [--only mailpit,planka] [--keep] [--dry-onboard] [--pull-missing] [--json out.json]
//
// `--round 1` (the default) checks scripts/eval/targets-acceptance-1.mjs; `--round 2` checks all
// ten targets of scripts/eval/targets-acceptance-2.mjs, the six selected and the four reserves.
// `--pull-missing` pulls an image that is not on this machine before its target starts and
// removes it again afterwards (the Docker VM here cannot hold all ten), after checking that
// at least `--min-free-gb` (default 1.5) is free; images that were already here are left alone.
//
// For each target: `start()` (two copies, seeded), `credentials()`, `reference()`, `truth()`,
// and then, with plain `fetch`:
//
//   - the seeded data is there, and the same amount of it, on both copies;
//   - the credentials are accepted by both copies;
//   - the same requests without credentials, and with `wrongCredentials()`, are refused;
//   - a credential spoiled for one environment only is refused there and accepted on the other;
//   - every public route answers without credentials;
//   - every hand-written curl command (targets without a description) is answered with 200 by
//     the baseline, sent as written (its `-H` headers and `-u` account);
//   - round 2: what the target says about itself (`traits`) is what was found: a description
//     where one is claimed, pairs with different identifiers where pairs are claimed; and the
//     six selected targets keep every selection rule;
//   - `secrets` lists every credential handed to Parity;
//   - with `--dry-onboard`: `onboard()` is called on a stand-in `parity.yaml` written here
//     (the anchors the existing targets rely on, NOT a file Parity wrote) as if `init` had
//     found no description, to show that it runs and what it would count. The real file is
//     only ever seen in the acceptance run.
//
// Then the containers are removed (unless `--keep`). Exit status 1 if any check failed.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { docker } from './harness.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const ROUND = Number(option('--round', '1'));
if (![1, 2].includes(ROUND)) throw new Error(`--round ${ROUND}: there are rounds 1 and 2`);
const set = await import(`./targets-acceptance-${ROUND}.mjs`);
const { NAMES, NETWORK, TARGETS } = set;
const PULL_MISSING = args.includes('--pull-missing');
const MIN_FREE_GB = Number(option('--min-free-gb', '1.5'));
const ONLY = option('--only', '').split(',').filter(Boolean);
const KEEP = args.includes('--keep');
const DRY_ONBOARD = args.includes('--dry-onboard');

function cleanup() {
  if (KEEP) return;
  try { docker('rm', '-f', ...NAMES); } catch {}
  set.removeAll?.();
  try { docker('network', 'rm', NETWORK); } catch {}
}

/** Free space in the Docker VM, in GB: what a pull would have to fit into. */
const freeGb = () => Number(docker('run', '--rm', 'alpine', 'df', '-k', '/').trim().split('\n').at(-1).split(/\s+/)[3]) / 1024 / 1024;
/** Pulls the target's image when it is not here. Returns the reference if it did. */
function pullIfMissing(target) {
  const image = set.IMAGES?.[target.image];
  if (!PULL_MISSING || !image) return null;
  try { docker('image', 'inspect', image); return null; } catch {}
  const free = freeGb();
  if (free < MIN_FREE_GB) throw new Error(`${free.toFixed(1)} GB free in the Docker VM, under ${MIN_FREE_GB}: not pulling ${image}`);
  docker('pull', '-q', image);
  return image;
}

/** A hand-written curl command as a request: its address, its `-H` headers, its `-u` account. */
function asRequest(line, base, credential) {
  const filled = line.replaceAll('$BASE', base).replaceAll('$TOKEN', credential);
  const headers = {};
  for (const [, name, value] of filled.matchAll(/-H "([^":]+):\s*([^"]*)"/g)) headers[name.toLowerCase()] = value;
  const account = /-u "([^"]+)"/.exec(filled)?.[1];
  if (account) headers.authorization = `Basic ${Buffer.from(account).toString('base64')}`;
  const url = /"(https?:\/\/[^"]+)"/.exec(filled)?.[1];
  if (!url) throw new Error(`no address in: ${line}`);
  return { url, headers };
}
/** How a probe's address is printed when it depends on identifiers: `{name}` for each. */
const placeholders = new Proxy({}, { get: (_, name) => `{${String(name)}}` });
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

const get = async (url, headers = {}) => {
  const res = await fetch(url, { headers, redirect: 'manual' });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, bytes: text.length };
};
const operationsIn = (text) => {
  const doc = JSON.parse(text);
  const count = { read: 0, write: 0 };
  for (const item of Object.values(doc.paths ?? {})) for (const method of Object.keys(item ?? {})) {
    if (['get', 'head'].includes(method)) count.read += 1;
    else if (['put', 'post', 'delete', 'patch'].includes(method)) count.write += 1;
  }
  return { version: doc.openapi ?? doc.swagger, ...count };
};
const refused = (status) => status === 401 || status === 403;

const results = [];
let failed = 0;
for (const target of TARGETS.filter((t) => ONLY.length === 0 || ONLY.includes(t.name))) {
  const row = { name: target.name, checks: [] };
  const check = (ok, text) => {
    row.checks.push({ ok, text });
    if (!ok) failed += 1;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${text}`);
  };
  console.log(`\n${target.name}: ${target.what}`);
  const began = Date.now();
  let pulled = null;
  try {
    pulled = pullIfMissing(target);
    if (pulled) console.log(`  note pulled ${pulled}; it is removed again after this target`);
    const bases = await target.start();
    const [a, b] = bases;
    check(bases.length === 2 && a !== b, `start(): two copies, ${a} and ${b}, in ${((Date.now() - began) / 1000).toFixed(0)} s`);
    const env = { ...(target.env ?? {}), ...((await target.credentials?.(a, b)) ?? {}) };
    check(Object.keys(env).length > 0 && Object.values(env).every((v) => typeof v === 'string' && v.length >= 6), `credentials: ${Object.keys(env).join(', ')}`);
    const sides = [['baseline', a], ['candidate', b]];
    const where = (probe, which) => (typeof probe.path === 'function' ? probe.path(target.ids(which)) : probe.path);

    // Seeded data, with the credentials.
    for (const probe of target.seeded) {
      const seen = [];
      for (const [which, base] of sides) {
        const res = await get(`${base}${where(probe, which)}`, target.authHeaders(env, which));
        let n = null;
        try { n = probe.count(res.data); } catch {}
        seen.push(`${which} ${res.status}: ${n}`);
        if (res.status !== 200 || n !== probe.expect) seen.ok = false;
      }
      check(seen.ok !== false, `seeded ${typeof probe.path === 'function' ? probe.path(placeholders) : probe.path}: expected ${probe.expect} (${seen.join('; ')})`);
    }

    // The same request refused without credentials and with wrong ones.
    const probe = target.seeded[0];
    const wrong = target.wrongCredentials('both');
    check(Object.keys(wrong).sort().join() === Object.keys(env).sort().join() && Object.keys(env).every((k) => wrong[k] !== env[k] && wrong[k].length === env[k].length), `wrongCredentials(): same variables, same lengths, different values`);
    for (const [which, base] of sides) {
      const none = await get(`${base}${where(probe, which)}`);
      check(none.status === 401 || none.status === 403 || none.status === 302, `${which}: no credentials → ${none.status}`);
      const bad = await get(`${base}${where(probe, which)}`, target.authHeaders(wrong, which));
      check(refused(bad.status), `${which}: wrong credentials → ${bad.status}`);
    }
    if (Object.keys(env).length > 1) {
      for (const spoiled of ['baseline', 'candidate']) {
        const mixed = target.wrongCredentials(spoiled);
        const seen = [];
        let ok = true;
        for (const [which, base] of sides) {
          const res = await get(`${base}${where(probe, which)}`, target.authHeaders(mixed, which));
          seen.push(`${which} ${res.status}`);
          if (which === spoiled ? !refused(res.status) : res.status !== 200) ok = false;
        }
        check(ok, `wrongCredentials('${spoiled}'): ${seen.join(', ')}`);
      }
    } else {
      console.log('  note one variable serves both environments: a credential cannot be spoiled for one of them only');
    }

    // Public routes.
    for (const route of target.publicRoutes) {
      const seen = [];
      let ok = true;
      for (const [which, base] of sides) {
        const res = await get(`${base}${route}`);
        seen.push(`${which} ${res.status}`);
        if (res.status !== 200) ok = false;
      }
      check(ok, `public ${route}: ${seen.join(', ')}`);
    }
    if (target.publicRoutes.length === 0) console.log('  note no public routes');

    // The description.
    if (target.reference) {
      let described = null;
      try { described = operationsIn(await target.reference(a, env)); } catch (error) { described = { error: String(error.message ?? error) }; }
      check(!described.error && described.read + described.write > 0, `reference(): ${described.error ?? `${described.version}, ${described.read + described.write} operations (${described.read} reads, ${described.write} writes)`}`);
      row.reference = described;
    } else {
      console.log('  note no description is served: reference() is omitted');
      // The user's own requests, as written, against the baseline.
      const calls = target.calls ?? [];
      // The credential the user's file holds: the baseline's own, or the one that serves both.
      const token = Object.entries(env).find(([k]) => k.endsWith('_BASELINE'))?.[1] ?? Object.values(env)[0] ?? '';
      const seen = [];
      for (const line of calls) {
        const { url, headers } = asRequest(line, a, token);
        const res = await get(url, headers);
        seen.push(res.status);
      }
      check(calls.length >= 8 && calls.length <= 12 && seen.every((s) => s === 200), `${calls.length} curl commands, answered by the baseline: ${seen.join(' ')}`);
      row.calls = calls.length;
    }

    // What the rig can pair itself.
    if (target.truth) {
      const pairs = await target.truth(a, b, env);
      const differing = pairs.filter(([x, y]) => x !== y);
      check(pairs.length > 0 && pairs.every(([x, y]) => x != null && y != null), `truth(): ${pairs.length} pairs, ${differing.length} of them with different identifiers (e.g. ${JSON.stringify(differing[0] ?? pairs[0])})`);
      row.truth = { pairs: pairs.length, differing: differing.length };
      // The acceptance run judges only pairs whose identifiers differ.
      if (target.traits?.truth) check(differing.length > 0, `truth(): the rig has ${differing.length} pairs of its own that the acceptance run can judge`);
    } else {
      console.log('  note identifiers are the same on both copies: truth() is omitted');
    }

    // Secrets.
    const secrets = target.secrets;
    check(Array.isArray(secrets) && secrets.length > 0 && secrets.every((s) => typeof s === 'string' && s.length >= 6) && Object.values(env).every((v) => secrets.includes(v)), `secrets: ${secrets.length} literal values, including every credential above`);
    if (DRY_ONBOARD) {
      const dir = mkdtempSync(path.join(tmpdir(), `acc${ROUND}-${target.name}-`));
      try {
        writeFileSync(path.join(dir, 'parity.yaml'), `version: 1\n\nenvironments:\n  baseline:\n    url: ${a}\n  candidate:\n    url: ${b}\n\nsources:\n  - workflows: ./tests/parity/\n\ngeneration:\n  seed: 42\n`);
        const steps = await target.onboard(dir, { baseline: a, candidate: b }, { out: '' }, env);
        const written = readFileSync(path.join(dir, 'parity.yaml'), 'utf8');
        const leaked = target.secrets.filter((s) => written.includes(s));
        const named = Object.keys(env).filter((name) => written.includes(`\${${name}}`));
        check(Array.isArray(steps.commands) && Number.isInteger(steps.lines) && leaked.length === 0, `onboard() on a stand-in file: ${steps.commands.length} commands, ${steps.lines} lines by hand, no credential written to parity.yaml; files: ${readdirSync(dir).join(', ')}`);
        if (ROUND >= 2) check(named.length === Object.keys(env).length, `onboard(): parity.yaml refers to every credential by its variable (${named.join(', ')})`);
        row.onboard = { commands: steps.commands, lines: steps.lines, notes: steps.notes, after: steps.after ?? null, stand_in_file: true };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (target.traits) {
      check(Boolean(target.reference) === target.traits.described && Boolean(target.truth) === target.traits.truth, `traits: ${JSON.stringify(target.traits)}`);
      row.traits = target.traits;
      row.reserve = target.reserve ?? null;
    }
    row.env = Object.keys(env);
    row.seconds = Math.round((Date.now() - began) / 1000);
  } catch (error) {
    check(false, `could not be prepared: ${String(error.message ?? error).slice(0, 400)}`);
  }
  results.push(row);
  cleanup();
  if (pulled) try { docker('rmi', pulled); } catch {}
}

if (set.rulesBroken && ONLY.length === 0) {
  const broken = set.rulesBroken(set.SELECTED);
  const ok = broken.length === 0;
  if (!ok) failed += 1;
  console.log(`\n${ok ? 'ok  ' : 'FAIL'} the six selected targets keep every selection rule${ok ? '' : `: broken: ${broken.join('; ')}`}`);
  results.push({ name: '(selection rules)', checks: [{ ok, text: ok ? 'every rule kept by the six selected targets' : broken.join('; ') }] });
}

console.log(`\n${results.length} targets, ${results.reduce((n, r) => n + r.checks.length, 0)} checks, ${failed} failed`);
const out = option('--json', '');
if (out) writeFileSync(out, `${JSON.stringify({ checked_at: new Date().toISOString(), round: ROUND, parity_run: false, results }, null, 2)}\n`);
process.exit(failed ? 1 : 0);
