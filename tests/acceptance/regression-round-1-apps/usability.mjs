#!/usr/bin/env node
// Onboarding, measured: from two addresses and the credentials to the first report, on
// applications that have ALREADY met the engine (a regression check, never validation).
//
//   PARITY_BIN=… PARITY_TEST_DOCKER_DNS=1.1.1.1 node tests/acceptance/regression-round-1-apps/usability.mjs \
//     --only ctfd,grocy,planka --out <directory> [--work <directory>]
//
// For each application it starts the two seeded copies the way the acceptance rig does
// (`start()` and `credentials()` of scripts/eval/targets-acceptance-1.mjs, behind the rig's
// proxy with no fault set), and then does what the target's `onboard()` does and nothing else:
// `parity init`, the hand-written lines (`onboard()` itself writes them), `parity import` where
// the target has one, and `parity compare` as a person would type it (not `--quiet`). It writes
// the terminal output of every command verbatim, the lines added by hand, the seconds from the
// start of the first command to the end of the one that wrote the first report, and what that
// report counts. The seconds contain no typing: the hand-written lines are inserted by program.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { PARITY, docker, leaves, proxy, report } from '../../../scripts/eval/harness.mjs';
import { NAMES, NETWORK, TARGETS } from '../../../scripts/eval/targets-acceptance-1.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const ONLY = option('--only', '').split(',').filter(Boolean);
const OUT = path.resolve(option('--out', '.'));
const WORK = path.resolve(option('--work', path.join(homedir(), '.cache/parity-measure/usability')));
mkdirSync(OUT, { recursive: true });

function cleanup() {
  try { docker('rm', '-f', '-v', ...NAMES); } catch {}
  try { docker('network', 'rm', NETWORK); } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

/** Runs the binary as the rig does (same environment), without `/usr/bin/time`: the output is the terminal's. */
const run = (argv, cwd, env) => new Promise((resolve) => {
  const started = performance.now();
  const child = spawn(PARITY, argv, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_COLOR: '1', ...env } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  child.on('close', (code) => resolve({ code, out, seconds: (performance.now() - started) / 1000 }));
});
const load = () => String(spawnSync('sysctl', ['-n', 'vm.loadavg'], { encoding: 'utf8' }).stdout ?? '').trim();

const results = [];
for (const target of TARGETS.filter((t) => ONLY.includes(t.name))) {
  console.error(`${target.name}: starting the two copies…`);
  const row = { name: target.name, what: target.what, binary: PARITY, load_before: load() };
  try {
    const [upstreamA, upstreamB] = await target.start();
    const env = { ...(target.env ?? {}), ...((await target.credentials?.(upstreamA, upstreamB)) ?? {}) };
    const secrets = (target.secrets ?? []).filter((s) => typeof s === 'string' && s.length >= 8);
    const mask = (text) => secrets.reduce((t, s) => t.split(s).join('[credential]'), text);
    const [a, b] = [await proxy(upstreamA, {}), await proxy(upstreamB, {})];
    const urls = { baseline: a.url, candidate: b.url };
    const dir = path.join(WORK, target.name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const transcript = [];
    const typed = [];
    const say = async (argv) => {
      const line = `parity ${argv.join(' ')}`;
      typed.push(line);
      const res = await run(argv, dir, env);
      transcript.push(`$ ${line}\n${res.out}${res.out.endsWith('\n') ? '' : '\n'}[exit ${res.code}, ${res.seconds.toFixed(2)} s]\n`);
      return res;
    };

    const began = performance.now();
    const init = await say(['init', ...(target.initArgs ?? []), '--baseline', urls.baseline, '--candidate', urls.candidate]);
    const afterInit = existsSync(path.join(dir, 'parity.yaml')) ? readFileSync(path.join(dir, 'parity.yaml'), 'utf8') : '';
    const steps = await target.onboard(dir, urls, init, env);
    const afterEdit = readFileSync(path.join(dir, 'parity.yaml'), 'utf8');
    const before = afterInit.split('\n');
    const added = afterEdit.split('\n').filter((line) => { const i = before.indexOf(line); if (i >= 0) { before.splice(i, 1); return false; } return true; });
    const calls = existsSync(path.join(dir, 'calls.sh')) ? mask(readFileSync(path.join(dir, 'calls.sh'), 'utf8')).trim().split('\n') : [];
    let imported = null;
    if (steps.after) imported = await say(steps.after);
    const compare = await say(['compare']);
    const seconds = (performance.now() - began) / 1000;
    const first = report(dir);

    const kinds = {};
    for (const s of first?.suggestions ?? []) kinds[s.rule.kind] = (kinds[s.rule.kind] ?? 0) + 1;
    const reasons = {};
    for (const s of (first?.scenarios ?? []).filter((x) => x.outcome === 'inconclusive')) reasons[s.reason_code ?? 'none'] = (reasons[s.reason_code ?? 'none'] ?? 0) + 1;
    Object.assign(row, {
      commands_counted_by_the_target: steps.commands,
      lines_by_hand_counted_by_the_target: steps.lines,
      notes: steps.notes,
      commands_typed: typed,
      description_found_by_init: /Found the/.test(init.out),
      lines_added_to_parity_yaml: added,
      curl_commands_written: calls,
      seconds_first_command_to_first_report: Number(seconds.toFixed(2)),
      seconds_by_command: { init: Number(init.seconds.toFixed(2)), import: imported ? Number(imported.seconds.toFixed(2)) : null, compare: Number(compare.seconds.toFixed(2)) },
      exit_codes: { init: init.code, import: imported?.code ?? null, compare: compare.code },
      first_report: first ? { ...first.summary, inconclusive_by_reason: reasons, preflight: first.preflight ?? null } : null,
      rules_proposed: (first?.suggestions ?? []).length,
      rules_proposed_by_kind: kinds,
      identity_proposals: (first?.identity?.proposals ?? []).length,
      compare_output_lines: compare.out.replace(/\n$/, '').split('\n').length,
      load_after: load(),
    });
    writeFileSync(path.join(OUT, `${target.name}-transcript.txt`), mask(transcript.join('\n')));
    writeFileSync(path.join(OUT, `${target.name}-compare-first-40-lines.txt`), `${mask(compare.out).split('\n').slice(0, 40).join('\n')}\n`);
    writeFileSync(path.join(OUT, `${target.name}-compare-last-40-lines.txt`), `${mask(compare.out).replace(/\n+$/, '').split('\n').slice(-40).join('\n')}\n`);
    writeFileSync(path.join(OUT, `${target.name}-parity.yaml`), mask(afterEdit));

    // What the candidate answers on the routes of the hand-written requests: whether an answer
    // holds any scalar the rig's faults could act on (used to rebuild the rig's list of routes).
    if (target.calls?.length) {
      row.candidate_answers = [];
      for (const line of target.calls) {
        const url = /curl "([^"]+)"/.exec(line)[1].replace('$BASE', upstreamB);
        const res = await fetch(url.replace(upstreamA, upstreamB), { headers: target.authHeaders(env, 'candidate') });
        const text = await res.text();
        let scalars = null;
        try { const parsed = JSON.parse(text); scalars = parsed !== null && typeof parsed === 'object' ? leaves(parsed).length : 0; } catch {}
        row.candidate_answers.push({ request: `GET ${new URL(url).pathname.replace(/\d{15,}/g, '{id}')}`, status: res.status, bytes: text.length, scalars_the_rig_sees: scalars });
      }
    }
    for (const probe of option('--probe', '').split(',').filter((p) => p.startsWith(`${target.name}:`))) {
      const route = probe.slice(target.name.length + 1);
      const res = await fetch(`${upstreamB}${route}`, { headers: target.authHeaders(env, 'candidate') });
      const text = await res.text();
      (row.probes ??= []).push({ request: `GET ${route}`, status: res.status, bytes: text.length, body: text.slice(0, 80) });
    }
    a.close();
    b.close();
  } catch (error) {
    row.error = String(error?.stack ?? error).slice(0, 900);
  }
  results.push(row);
  writeFileSync(path.join(OUT, 'usability.json'), `${JSON.stringify({ measured_at: new Date().toISOString(), regression_check_on_already_exposed_applications: true, applications: results }, null, 2)}\n`);
  console.error(`${target.name}: ${row.error ? `FAILED: ${row.error}` : `${row.seconds_first_command_to_first_report} s to the first report`}`);
  cleanup();
}
