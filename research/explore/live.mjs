// The live part of EX-1: the previous engine and the probe against a pair of identical local
// containers of Mailpit, Grocy and CTFd, the three applications of round 1 that were run with
// reads only.
//
//     node live.mjs --dry-run                 what would be started, and nothing is
//     node live.mjs                           all three, one after another
//     node live.mjs --only mailpit,ctfd       some of them
//     node live.mjs --keep                    leave the containers up afterwards
//
// Environment: PARITY_PREVIOUS_BIN (the previous engine's binary; default
// ../../target/release/parity), PARITY_EXPLORE_OUT (default results/live), CARGO_TARGET_DIR.
//
// The containers are the round 1 rig's own: `scripts/eval/targets-acceptance-1.mjs` names the
// images by digest, starts the two copies on 127.0.0.1 (ports 19101 to 19132), seeds both with
// the same data and gives each its credential. This script calls that file's `start()` and
// changes nothing in it. `start()` first removes every container named `acc1-…`: that is the
// round 1 set and nothing else. No container of another name is touched, and this script
// refuses to go on if the addresses it is handed are not on 127.0.0.1.
//
// For each application it then runs `live.sh`, which gives both engines the description the
// round 1 rig saved, GET only, and reads both with the same ledger; the probe is repeated 20
// times. Mailpit's unread count is read before anything is sent, after the previous engine and
// after the probe. At the end `explore twenty-five` prints number 2 of the specification.
//
// Not to be pointed at an application of a held-out selection. It cannot be by name: the three
// names are fixed here and in `live.sh`.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);

const APPLICATIONS = ['mailpit', 'grocy', 'ctfd'];
const only = option('--only', APPLICATIONS.join(',')).split(',').filter(Boolean);
for (const name of only) {
  if (!APPLICATIONS.includes(name)) {
    console.error(`live.mjs: only ${APPLICATIONS.join(', ')}; not ${name}`);
    process.exit(2);
  }
}
const OUT = path.resolve(process.env.PARITY_EXPLORE_OUT ?? path.join(HERE, 'results/live'));
const PREVIOUS = path.resolve(process.env.PARITY_PREVIOUS_BIN ?? path.join(HERE, '../../target/release/parity'));
const SAVED = process.env.PARITY_ROUND1_CACHE ?? path.join(homedir(), '.cache/parity-bench/round1/acceptance-1');
const CONTAINERS = { mailpit: ['acc1-mailpit-a', 'acc1-mailpit-b'], grocy: ['acc1-grocy-a', 'acc1-grocy-b'], ctfd: ['acc1-ctfd-a', 'acc1-ctfd-b'] };

// The rig's own definitions. Importing them starts nothing.
const { TARGETS, IMAGES } = await import('../../scripts/eval/targets-acceptance-1.mjs');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

if (flag('--dry-run')) {
  console.log('Nothing is started. This is what `node live.mjs` would do:');
  for (const name of only) {
    console.log(`\n${name}`);
    console.log(`  image, by digest: ${IMAGES[name]}`);
    console.log(`  containers: ${CONTAINERS[name].join(', ')} (after removing every container named acc1-…)`);
    const saved = path.join(SAVED, name, 'openapi.json');
    console.log(`  description: ${saved}${existsSync(saved) ? ` (sha256 ${sha256(readFileSync(saved))})` : ' (missing: the one the baseline serves would be saved and used)'}`);
    console.log(`  then: ./live.sh ${name} <baseline> <candidate> <credentials>, writing to ${OUT}`);
  }
  console.log(`\nprevious engine: ${PREVIOUS}${existsSync(PREVIOUS) ? ` (sha256 ${sha256(readFileSync(PREVIOUS))})` : ' (missing)'}`);
  process.exit(0);
}

if (!existsSync(PREVIOUS)) {
  console.error(`live.mjs: the previous engine's binary is not at ${PREVIOUS}; set PARITY_PREVIOUS_BIN`);
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });
const docker = (...argv) => execFileSync('docker', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const record = [];

for (const name of only) {
  const target = TARGETS.find((candidate) => candidate.name === name);
  console.log(`\n# ${name}: starting two copies of ${IMAGES[name]}`);
  const [baseline, candidate] = await target.start();
  for (const address of [baseline, candidate]) {
    if (!address.startsWith('http://127.0.0.1:')) throw new Error(`${address} is not on 127.0.0.1`);
  }
  // What is really running, as Docker reports it: the image each container was started from.
  const running = CONTAINERS[name].map((container) => `${container} ${docker('inspect', '--format', '{{.Config.Image}} {{.Image}}', container)}`);
  const environment = { ...(target.env ?? {}), ...(target.credentials?.() ?? {}) };

  // The description the round 1 rig saved, and whether the running baseline still serves it.
  const served = await target.reference(baseline);
  let cache = SAVED;
  const saved = path.join(SAVED, name, 'openapi.json');
  let description;
  if (existsSync(saved)) {
    description = `saved by the round 1 rig, sha256 ${sha256(readFileSync(saved))}; the baseline serves sha256 ${sha256(served)}`;
  } else {
    cache = mkdtempSync(path.join(tmpdir(), 'parity-explore-live-'));
    mkdirSync(path.join(cache, name), { recursive: true });
    writeFileSync(path.join(cache, name, 'openapi.json'), served);
    description = `none saved; the one the baseline serves was used, sha256 ${sha256(served)}`;
  }

  // Mailpit marks a message as read when it is read. The count is the specification's number 9.
  const unread = async () => {
    if (name !== 'mailpit') return null;
    const out = [];
    for (const [which, base] of [['baseline', baseline], ['candidate', candidate]]) {
      const answer = await fetch(`${base}/api/v1/messages?limit=1`, { headers: target.authHeaders(environment, which) });
      const body = await answer.json();
      out.push({ environment: which, unread: body.unread ?? body.messages_unread ?? null, total: body.total ?? null });
    }
    return out;
  };
  const unreadAtStart = await unread();

  const pairs = Object.entries(environment).map(([key, value]) => `${key}=${value}`);
  const phase = (which) =>
    spawnSync('./live.sh', [name, baseline, candidate, ...pairs], {
      cwd: HERE,
      stdio: 'inherit',
      env: { ...process.env, PARITY_PREVIOUS_BIN: PREVIOUS, PARITY_EXPLORE_OUT: OUT, PARITY_ROUND1_CACHE: cache, PARITY_LIVE_PHASE: which },
    }).status;
  const before = phase('before');
  const unreadBetween = await unread();
  const after = phase('after');
  const unreadAtEnd = await unread();
  record.push({
    application: name,
    image: IMAGES[name],
    containers: running,
    baseline,
    candidate,
    description,
    live_sh_exit: before === 0 && after === 0 ? 0 : 1,
    unread_before_anything_was_sent: unreadAtStart,
    unread_after_the_previous_engine: unreadBetween,
    unread_after_the_probe: unreadAtEnd,
  });
  if (unreadAtStart) {
    console.log(`mailpit unread, before anything was sent: ${JSON.stringify(unreadAtStart)}; after the previous engine: ${JSON.stringify(unreadBetween)}; after the probe and its 20 repeats: ${JSON.stringify(unreadAtEnd)}`);
  }
  if (!flag('--keep')) {
    try { docker('rm', '-f', ...CONTAINERS[name]); } catch (error) { console.error(`could not remove ${CONTAINERS[name].join(', ')}: ${error.message}`); }
  }
}

writeFileSync(path.join(OUT, 'live.json'), `${JSON.stringify({ date: new Date().toISOString(), previous_engine: PREVIOUS, previous_engine_sha256: sha256(readFileSync(PREVIOUS)), runs: record }, null, 1)}\n`);
const explore = path.join(process.env.CARGO_TARGET_DIR ?? path.join(homedir(), '.cache/parity-research-target'), 'release/parity-explore');
const report = spawnSync(explore, ['twenty-five', '--out', OUT], { cwd: HERE, encoding: 'utf8' });
writeFileSync(path.join(OUT, 'the-25-live.txt'), report.stdout ?? '');
process.stdout.write(report.stdout ?? '');
process.exit(record.every((run) => run.live_sh_exit === 0) && report.status === 0 ? 0 : 1);
