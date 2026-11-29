// Round 1's applications once more, for the REGRESSION CHECK under the amended protocol
// (ENGINE_QUALITY.md §10: "Where an exposed round 1 application can be run again, it is run
// under the amended protocol and reported beside the original figures, as a regression check
// on an application the engine has already seen and never as validation").
//
// These are the targets of ./targets-acceptance-1.mjs as they were (that file, and round 1's
// results, are not changed), each with what the amended protocol asks of a target:
//
//   traits.writes   whether it is compared with writes (Unleash is; the other five are not).
//   stateReset      the `state:` section its application needs, as a user would write it,
//                   with the scripts and the commands that go with it; every line of it is
//                   counted as written by hand. Or:
//   noStateReset    why it needs none, with what `verify-targets.mjs --round 1 --reads` showed
//                   on the application itself.
//   disturb         for `verify-targets.mjs --round 1-regression --reset`: changes the state
//                   through the application's own API, so that the reset has something to
//                   put back.
//
// Unleash is the application round 1 lost: the rig's own request was answered 429 and the rig
// stopped. Its `truth()` here goes through ./rig.mjs, which waits and asks again; whether that
// is enough to bring it through is not known until the check is run.
//
// NOTHING HERE HAS BEEN RUN THROUGH PARITY. scripts/eval-acceptance-1-regression.mjs does that.
import { NAMES, NETWORK, IMAGES, TARGETS as ROUND_1 } from './targets-acceptance-1.mjs';
import { must, pairBy, request } from './rig.mjs';

export { IMAGES, NAMES, NETWORK };

// ───────────────────────────── mailpit ─────────────────────────────

// Reading a message marks it as read, and that stays: the lists then say so, and the count of
// unread messages falls with every run. Mailpit's own API puts it back in one request.
const MAILPIT_RESET = {
  config: ['state:', '  reset:', '    - request: {"method": "PUT", "path": "/api/v1/messages", "body": {"Read": false}}'],
  notes: ['every message is marked unread again, as it was when it arrived, by one request of Mailpit\'s own API that Parity sends to each environment with its credentials'],
};
async function disturbMailpit(base, auth) {
  const did = [];
  for (const message of (await must(`${base}/api/v1/messages?limit=100`, { headers: auth })).messages.slice(0, 3)) {
    const res = await request(`${base}/api/v1/message/${message.ID}`, { headers: auth, attempts: 1 });
    did.push(`a message read ${res.status}`);
  }
  return did;
}

// ───────────────────────────── unleash ─────────────────────────────

const UNLEASH_SAVE = `#!/bin/sh
# Run once by hand, while both Unleashes hold their starting data: keeps a copy of each database.
set -eu
docker stop acc1-unleash-a acc1-unleash-b >/dev/null
for db in unleash_a unleash_b; do
  docker exec acc1-unleash-pg psql -q -U postgres -c "CREATE DATABASE \${db}_seed TEMPLATE \${db}"
done
docker start acc1-unleash-a acc1-unleash-b >/dev/null
`;
const UNLEASH_RESTORE = `#!/bin/sh
# Run by Parity before every comparison (state.reset), once for each environment: puts that
# Unleash's database back as save-state.sh kept it and waits until it answers again.
set -eu
case "$PARITY_ENVIRONMENT" in baseline) s=a ;; candidate) s=b ;; esac
docker kill "acc1-unleash-$s" >/dev/null 2>&1 || true
docker exec acc1-unleash-pg psql -q -U postgres -c "DROP DATABASE IF EXISTS unleash_$s WITH (FORCE)" -c "CREATE DATABASE unleash_$s TEMPLATE unleash_\${s}_seed"
docker start "acc1-unleash-$s" >/dev/null
n=0
until curl -fsS -o /dev/null "http://$(docker port "acc1-unleash-$s" 4242)/health" 2>/dev/null; do
  n=$((n + 1)); [ "$n" -lt 300 ] || { echo "acc1-unleash-$s did not come back" >&2; exit 1; }
  sleep 0.2
done
`;
async function disturbUnleash(base, auth) {
  const did = [];
  const send = async (what, route, options) => did.push(`${what} ${(await request(`${base}/api/admin/${route}`, { headers: auth, attempts: 1, ...options })).status}`);
  await send('a flag more', 'projects/default/features', { body: { name: 'left-behind', description: 'made by the check of the reset', type: 'release', impressionData: false } });
  await send('a seeded flag archived', 'projects/default/features/invoice-pdf', { method: 'DELETE' });
  await send('a tag more', 'tags', { body: { type: 'team', value: 'nobody' } });
  await send('a seeded flag switched off', 'projects/default/features/new-basket/environments/development/off', { method: 'POST' });
  return did;
}

// ───────────────────────────── what each application needs ─────────────────────────────

const STATE = {
  mailpit: {
    writes: false,
    stateReset: async () => MAILPIT_RESET,
    disturb: async (a, b, env, target) => [...(await disturbMailpit(a, target.authHeaders(env, 'baseline'))), ...(await disturbMailpit(b, target.authHeaders(env, 'candidate')))],
  },
  unleash: {
    writes: true,
    stateReset: async () => ({
      config: ['state:', '  reset:', '    - command: ./restore-state.sh'],
      files: { 'save-state.sh': UNLEASH_SAVE, 'restore-state.sh': UNLEASH_RESTORE },
      commands: ['./save-state.sh'],
      notes: ['a copy of each database, taken once with ./save-state.sh, replaces the database before every comparison (./restore-state.sh), and the application is started again on it; it uses docker and no credential'],
    }),
    disturb: async (a, b, env, target) => [...(await disturbUnleash(a, target.authHeaders(env, 'baseline'))), ...(await disturbUnleash(b, target.authHeaders(env, 'candidate')))],
    // Round 1 lost this application to a 429 answered to this very read: here every request of it waits and is asked again.
    truth: async (a, b, env, target) => {
      const strategies = async (base) => {
        const out = [];
        for (const flag of (await must(`${base}/api/admin/projects/default/features`, { headers: target.authHeaders(env, 'baseline') })).features) {
          const full = await must(`${base}/api/admin/projects/default/features/${flag.name}`, { headers: target.authHeaders(env, 'baseline') });
          for (const environment of full.environments ?? []) for (const s of environment.strategies ?? []) out.push({ key: `${flag.name}|${environment.name}|${s.name}`, id: s.id });
        }
        return out;
      };
      return pairBy(await strategies(a), await strategies(b), 'key');
    },
  },
  grocy: {
    writes: false,
    noStateReset: 'compared with reads only (generation.methods: [GET]); 47 reads of each copy, every GET operation of its description, made three times over with ten refused requests, changed nothing that was read back but the time of the last change to its database and its clock, which move by themselves (seen without Parity, verify-targets.mjs --round 1-regression --reads, 29 November 2026)',
  },
  ctfd: {
    writes: false,
    noStateReset: 'compared with reads only (generation.methods: [GET]); 116 reads of each copy, every GET operation of its description, made three times over with ten refused requests, changed nothing that was read back (seen without Parity, verify-targets.mjs --round 1-regression --reads, 29 November 2026)',
  },
  traccar: {
    writes: false,
    noStateReset: 'twelve hand-written reads and nothing else; made three times over with ten refused requests, they changed nothing that was read back but the free disk space the server reports (seen without Parity, verify-targets.mjs --round 1-regression --reads, 29 November 2026)',
  },
  planka: {
    writes: false,
    noStateReset: 'eleven hand-written reads and nothing else; they and the reads of what was seeded, made three times over with ten refused requests, changed nothing that was read back (seen without Parity, verify-targets.mjs --round 1-regression --reads, 29 November 2026)',
  },
};

/** Round 1's target with what the amended protocol asks of it. Its own members, getters included, are reached through it unchanged. */
function amended(target) {
  const more = STATE[target.name];
  const made = Object.create(target);
  // Its image by its key in IMAGES, so that `verify-targets.mjs --pull-missing` pulls it and removes it again.
  made.image = target.name;
  made.traits = { writes: more.writes };
  if (more.stateReset) made.stateReset = more.stateReset;
  if (more.noStateReset) made.noStateReset = more.noStateReset;
  if (more.disturb) made.disturb = (a, b, env) => more.disturb(a, b, env, target);
  if (more.truth) made.truth = (a, b, env) => more.truth(a, b, env ?? target.env ?? {}, target);
  return made;
}

export const TARGETS = ROUND_1.map(amended);
/** The applications round 1 completed, and so exposed; and the one it lost. */
export const EXPOSED = ['mailpit', 'grocy', 'ctfd', 'traccar', 'planka'];
export const LOST = ['unleash'];
