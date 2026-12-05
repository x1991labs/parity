// A simulation over the decision table: the credential check as it is at 781b38c (a line-by-line
// port of check_credentials, runner.rs:432-643), and the proposed procedure, scored on both
// halves of H6.
//
//   node sim.mjs            scores both on every cell of the table
//   MATRIX_JSON=<file> node sim.mjs --validate
//                           also compares the port with what the binary did (the table
//                           matrix.mjs wrote: 4,368 cells, each run with the check on and off)
//
// Exit 0 when the port agrees with the binary on every cell (or validation was not asked for).
import { readFileSync, existsSync } from 'node:fs';
import { operations, evidence, answer, credentialOf, SOURCES, CREDS, APIS, BASE_APIS, REFUSALS, SCHEMES } from '../../lib/preflight-cell.mjs';

// ───────────────────────────── the world of one cell ─────────────────────────────

function world(cell) {
  const ops = operations(cell.api);
  const firstProtected = ops.find(([, kind]) => kind === 'protected')?.[0];
  const kinds = new Map(ops);
  const reads = [];
  for (const e of evidence(cell.source, ops)) if (!reads.some((r) => r.path === e.path)) reads.push(e);
  // `auth:` is the only form the check at 781b38c counts as "configured".
  const inAuth = ['bearer', 'basic', 'header'].includes(cell.scheme);
  const sides = ['baseline', 'candidate'];
  const credential = Object.fromEntries(sides.map((s) => [s, credentialOf(cell.creds, s)]));
  let sent = 0;
  const ask = (side, path, withCredentials) => {
    sent += 1;
    const a = answer({
      kind: kinds.get(path),
      refusal: cell.refusal,
      // A credential outside `auth:` cannot be taken off by the check as it is.
      credential: withCredentials ? credential[side] : 'none',
      regressed: side === 'candidate' && cell.creds === 'right/candidate-regressed',
      standIn: side === 'candidate' && cell.creds === 'right/candidate-stand-in',
      first: path === firstProtected,
    });
    return { status: a.status, type: a.body === 'page' ? 'html' : a.body === 'redirect' ? 'none' : 'json', location: a.body === 'redirect' ? '/login' : null };
  };
  return { cell, ops, reads, inAuth, credential, ask, sent: () => sent };
}

// ───────────────────────────── the check as it is (781b38c) ─────────────────────────────

function current(w) {
  const rank = (e) => (e.evidence === 'declared' ? 0 : e.evidence === 'flagged' ? 1 : 2);
  const reads = [...w.reads].sort((a, b) => rank(a) - rank(b) || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (reads.length === 0) return null;
  const declared = (e) => e.evidence === 'declared';
  const knows = reads.some(declared);
  const mostlyProtected = reads.filter(declared).length * 2 > reads.length;
  const configured = (side) => w.inAuth && w.credential[side] !== 'none';
  const anyConfigured = configured('baseline') || configured('candidate');
  let requests = 0;
  const probes = [];
  const ask = (e, withCredentials) => {
    requests += 2;
    return { request: `GET ${e.path}`, with: withCredentials, secured: declared(e), baseline: w.ask('baseline', e.path, withCredentials || !w.inAuth).status, candidate: w.ask('candidate', e.path, withCredentials || !w.inAuth).status };
  };
  const answered = (s) => s !== null && s < 400;
  if (knows || !anyConfigured) {
    for (const e of reads.slice(0, 3)) probes.push(ask(e, true));
  } else {
    let controlled = false;
    const queue = [...reads];
    while (requests < 6) {
      const e = queue.shift();
      if (!e) break;
      const probe = ask(e, true);
      const worth = !controlled && requests < 6 && (answered(probe.baseline) || answered(probe.candidate));
      probes.push(probe);
      if (worth) {
        probes.push(ask(e, false));
        controlled = true;
      }
    }
  }
  const judge = (of, other, has) => {
    const withC = probes.filter((p) => p.with);
    const relevant = withC.filter((p) => !knows || p.secured);
    if (relevant.length === 0) return 'not_established';
    if (relevant.every((p) => [401, 403].includes(of(p)) && answered(other(p)))) return 'rejected';
    const unrecognised = relevant.filter((p) => of(p) === 401).length;
    if (knows) {
      if (has && relevant.some((p) => answered(of(p)))) return 'accepted';
      if (unrecognised === relevant.length && (mostlyProtected || has)) return 'rejected';
      return has && unrecognised > 0 ? 'rejected' : 'not_established';
    }
    if (has) {
      const shown = withC.some((p) => answered(of(p)) && probes.some((c) => !c.with && c.request === p.request && [401, 403].includes(of(c))));
      if (shown) return 'accepted';
      return unrecognised > 0 ? 'rejected' : 'not_established';
    }
    return unrecognised === relevant.length ? 'rejected' : 'not_established';
  };
  const baseline = judge((p) => p.baseline, (p) => p.candidate, configured('baseline'));
  const candidate = judge((p) => p.candidate, (p) => p.baseline, configured('candidate'));
  return { baseline, candidate, requests, probes: probes.map((p) => `${p.request}${p.with ? '' : ' (no credentials)'} -> ${p.baseline}/${p.candidate}`) };
}

// ───────────────────────────── the proposed procedure ─────────────────────────────
//
// Evidence, per environment and operation, from at most six requests in total:
//   control   the operation asked WITHOUT anything the environment adds (auth, credentials in
//             the URL, credential headers and query members). Sent to one environment; the two
//             are copies of one application, so it says what the operation does for both.
//   gated     the control was refused (401, 403, a redirect elsewhere, 404, or a web page
//             where the credentialed answer is JSON).
//   ACCEPT    a gated operation answered 2xx to the environment's credentials.
//   REJECT    the environment answered 401 to its credentials.
//   SAME      a gated operation answered the credentials exactly as it answers nobody.
// Rules:
//   1. Candidates in order of evidence: declared, then recorded with a credential, then the
//      rest; reads with a made-up identifier last; then address. The order only decides where
//      the controls are spent; it is never itself evidence.
//   2. Find the first gated operation with controls (one request each, at most four), then ask
//      it with credentials in both environments.
//   3. While an environment has no ACCEPT and requests remain, get a second opinion on another
//      gated operation: control, then the environment still open (baseline first).
//   4. An operation that answers 401 to an environment which has an ACCEPT elsewhere is not
//      about these credentials (it needs something else): its REJECT is set aside in both.
//   5. accepted = an ACCEPT. rejected = a REJECT not set aside; or SAME where the other
//      environment has an ACCEPT on that operation. Otherwise not established, saying which
//      of "nothing asked refuses anonymous callers" / "the credentials made no difference" /
//      "no answer" applies.
//   6. An ACCEPT of the candidate is confirmed with a control of its own when a request is
//      left (a stand-in that answers everyone must not be credited with accepting anything).
// `sameIsRejection`: the optional stricter rule (variant B): an environment whose credentials
//   make no difference on two gated operations (or on every gated operation there is), where
//   the control is a plain refusal (401, 403 or a redirect elsewhere), is rejected.
function proposed(w, { sameIsRejection = false } = {}) {
  const BUDGET = 6;
  let used = 0;
  const log = [];
  const rank = (e) => (e.evidence === 'declared' ? 0 : e.evidence === 'flagged' ? 1 : 2);
  // The engine knows which reads carry a made-up identifier when it generated them itself.
  const madeUp = (e) => (e.kind === 'missing' && w.cell.source.startsWith('oas') ? 1 : 0);
  const queue = [...w.reads].sort((a, b) => rank(a) - rank(b) || madeUp(a) - madeUp(b) || a.path.length - b.path.length || (a.path < b.path ? -1 : 1));
  const total = queue.length;
  // Credentials in any form count (auth, URL, headers, query).
  const sides = ['baseline', 'candidate'].filter((s) => w.credential[s] !== 'none');
  if (sides.length === 0) return { baseline: 'not_established', candidate: 'not_established', requests: 0, log: ['no credentials configured: nothing to check'], reason: 'none configured' };
  const otherOf = (side) => (side === 'baseline' ? 'candidate' : 'baseline');
  const sig = (r) => `${r.status} ${r.type}${r.location ? ` ${r.location}` : ''}`;
  const ok = (r) => r.status >= 200 && r.status < 300;
  const refusedOutright = (r) => r.status === 401 || r.status === 403;
  const control = (e) => { used += 1; const r = w.ask('baseline', e.path, false); log.push(`control GET ${e.path} -> ${sig(r)}`); return r; };
  const seen = { baseline: new Map(), candidate: new Map() }; // what each environment answered its credentials, by operation
  const probe = (side, e) => { used += 1; const r = w.ask(side, e.path, true); seen[side].set(e.path, r); log.push(`${side} GET ${e.path} -> ${sig(r)}`); return r; };
  const blank = () => ({ accept: [], reject: [], same: [], strongSame: [], unverified: [] });
  const ev = { baseline: blank(), candidate: blank() };
  const controls = new Map();
  const gatedOps = [];
  const screenedPublic = [];
  const classify = (side, e, c0, r) => {
    if (r.status === 401) return ev[side].reject.push(e.path);
    // The operation refuses a caller without credentials and answered these.
    if (ok(r) && sig(r) !== sig(c0)) return ev[side].accept.push(e.path);
    // "Who are you?" without credentials, "no such thing" with them: the caller was recognised.
    if (c0.status === 401 && r.status === 404) return ev[side].accept.push(e.path);
    if (sig(r) === sig(c0)) {
      ev[side].same.push(e.path);
      if (refusedOutright(c0) || (c0.status >= 300 && c0.status < 400 && c0.location && c0.location.replace(/\/$/, '') !== e.path.replace(/\/$/, ''))) ev[side].strongSame.push(e.path);
    }
    return null;
  };
  const uncontrolled = (side, e, r) => { if (r.status === 401) ev[side].reject.push(e.path); else if (ok(r)) ev[side].unverified.push(e.path); };
  const gate = (c0) => !ok(c0) || c0.type === 'html';
  const open = () => sides.filter((s) => ev[s].accept.length === 0);

  // 2. The first operation that refuses an anonymous caller (a web page counts as a refusal
  //    to a request that asked for JSON; whether it is one is settled by the credentialed answer).
  let first = null;
  while (queue.length && used < 4) {
    const e = queue.shift();
    const c0 = control(e);
    controls.set(e.path, c0);
    if (gate(c0)) { first = e; break; }
    screenedPublic.push(e);
  }
  // 6. An ACCEPT of the candidate rests on the baseline's control. It is confirmed with a
  //    control of the candidate's own as soon as it appears: a candidate that answers the
  //    operation to anyone (a stand-in, or protection that has gone) accepted nothing.
  let unconfirmed = null;
  const confirm = () => {
    if (!ev.candidate.accept.length || used >= BUDGET || unconfirmed) return;
    const path = ev.candidate.accept[0];
    used += 1;
    const own = w.ask('candidate', path, false);
    log.push(`control (candidate) GET ${path} -> ${sig(own)}`);
    if (sig(own) === sig(seen.candidate.get(path))) { unconfirmed = path; ev.candidate.accept = []; ev.candidate.withdrawn = true; }
    else ev.candidate.confirmed = true;
  };
  if (!first) {
    // Nothing screened refuses an anonymous caller. What is left goes on the next candidate
    // with credentials: only a 401, or a refusal the other environment does not give, is evidence.
    const e = queue.shift();
    if (e) for (const side of sides) if (used < BUDGET) uncontrolled(side, e, probe(side, e));
  } else {
    gatedOps.push(first.path);
    for (const side of sides) classify(side, first, controls.get(first.path), probe(side, first));
    if (ev.candidate.accept.length && !ev.baseline.accept.length) confirm();
    // 3. Second opinions, for an environment that has no ACCEPT (a withdrawn one is not asked again).
    const open2 = () => open().filter((s) => !ev[s].withdrawn);
    while (open2().length && queue.length && used < BUDGET) {
      const left = BUDGET - used;
      const e = queue.shift();
      if (left >= 2) {
        const c0 = control(e);
        controls.set(e.path, c0);
        if (gate(c0)) {
          gatedOps.push(e.path);
          for (const side of open2()) if (used < BUDGET) classify(side, e, c0, probe(side, e));
          if (ev.candidate.accept.length && !ev.candidate.confirmed && !ev.baseline.accept.length) confirm();
        } else screenedPublic.push(e);
      } else {
        const side = open2()[0];
        uncontrolled(side, e, probe(side, e));
      }
    }
  }
  confirm();
  // 4. Operations that answer 401 to credentials accepted elsewhere are set aside.
  const setAside = new Set();
  for (const side of sides) if (ev[side].accept.length) for (const path of ev[side].reject) setAside.add(path);
  // An operation one environment answers (2xx) and the other refuses outright, with credentials sent to both.
  // Outright: 401, 403, or the redirect elsewhere that a caller without credentials gets. A 404 is not: it may be an identifier the other installation does not have.
  const sentAway = (path, r) => r.status >= 300 && r.status < 400 && controls.has(path) && sig(r) === sig(controls.get(path)) && r.location && r.location.replace(/\/$/, '') !== path.replace(/\/$/, '');
  const oneSided = (side) => [...seen[side].entries()].filter(([path, r]) => !setAside.has(path) && (refusedOutright(r) || sentAway(path, r)) && seen[otherOf(side)].has(path) && ok(seen[otherOf(side)].get(path)) && seen[otherOf(side)].get(path).type !== 'html' && unconfirmed !== path).map(([path]) => path);
  const decide = (side) => {
    if (!sides.includes(side)) return ['not_established', 'no credentials configured for this environment'];
    const e = ev[side];
    if (e.accept.length) return ['accepted', `GET ${e.accept[0]} refuses a caller without credentials and answered these`];
    const rejects = e.reject.filter((p) => !setAside.has(p));
    if (rejects.length) return ['rejected', `401 to the credentials on ${rejects.map((p) => `GET ${p}`).join(', ')}`];
    const lone = oneSided(side);
    if (lone.length) return ['rejected', `GET ${lone[0]} is refused here and answered by the other environment`];
    if (unconfirmed && side === 'candidate') return ['not_established', `the candidate answers GET ${unconfirmed} without credentials, which the baseline refuses`];
    if (sameIsRejection && e.strongSame.length >= 1 && e.strongSame.length === e.same.length && (e.strongSame.length >= 2 || gatedOps.length === total)) return ['rejected', `the credentials make no difference on ${e.strongSame.map((p) => `GET ${p}`).join(', ')}`];
    if (e.same.length) return ['not_established', `the credentials made no difference on ${e.same.map((p) => `GET ${p}`).join(', ')}`];
    if (gatedOps.length === 0) return ['not_established', `nothing asked refuses a caller without credentials (${screenedPublic.length} asked, ${queue.length} not asked)`];
    return ['not_established', 'the answers do not say'];
  };
  const [b, bWhy] = decide('baseline');
  const [c, cWhy] = decide('candidate');
  return { baseline: b, candidate: c, requests: used, log, reason: `${bWhy} | ${cWhy}` };
}

// ───────────────────────────── scoring ─────────────────────────────

const cells = [];
for (const source of SOURCES) for (const creds of CREDS) for (const api of APIS) for (const refusal of REFUSALS) cells.push({ source, creds, api, refusal, scheme: 'bearer' });
for (const scheme of SCHEMES.filter((s) => s !== 'bearer')) for (const source of SOURCES) for (const creds of CREDS.slice(0, 5)) for (const api of BASE_APIS) cells.push({ source, creds, api, refusal: '401', scheme });
const key = (c) => [c.source, c.scheme, c.creds, c.api, c.refusal].join(' | ');

function truth(cell) {
  const ops = operations(cell.api);
  const anyProtected = ops.some(([, kind]) => kind !== 'public');
  const wrong = ['baseline', 'candidate'].filter((s) => credentialOf(cell.creds, s) === 'bad');
  const working = cell.creds.startsWith('right');
  // A rejection the application expresses in a status an observer can tell from "nobody":
  // 401. The other styles are scored too, and reported apart.
  return { wrong, mustStop: wrong.length > 0 && anyProtected, working, anyProtected };
}

const procedures = {
  'as it is (781b38c)': (w) => current(w),
  'proposed': (w) => proposed(w),
  'proposed, variant B': (w) => proposed(w, { sameIsRejection: true }),
};
const plain = (cell) => BASE_APIS.includes(cell.api);
const anomaly = (cell) => cell.creds.includes('/');
const strata = {
  'A. plain applications (all protected ... all public)': (cell) => plain(cell) && !anomaly(cell),
  'B. applications with operations a working credential does not open': (cell) => !plain(cell) && !anomaly(cell),
  'C. working credentials, the candidate regressed on one operation': (cell) => cell.creds === 'right/candidate-regressed',
  'D. working credentials, the candidate is a stand-in that answers 200 {} to anyone': (cell) => cell.creds === 'right/candidate-stand-in',
};
const styles = { 'says 401': ['401'], 'says 403 or redirects to a sign-in page': ['403', '302'], 'says 404': ['404'], 'answers 200 (sign-in page, or an error body)': ['html200', 'json200'] };
const detail = {};
let maxRequests = 0;
const results = {};
for (const [name, run] of Object.entries(procedures)) {
  detail[name] = [];
  results[name] = {};
  for (const cell of cells) {
    const w = world(cell);
    const out = run(w);
    const t = truth(cell);
    const rejected = out ? ['baseline', 'candidate'].filter((side) => out[side] === 'rejected') : [];
    const stopped = rejected.length > 0;
    maxRequests = Math.max(maxRequests, w.sent());
    if (out && out.requests !== w.sent()) throw new Error(`request count mismatch in ${key(cell)}`);
    const faults = [];
    if (t.mustStop) { if (!stopped) faults.push('MISSED-STOP'); else if (!(t.wrong.every((side) => rejected.includes(side)) && rejected.every((side) => t.wrong.includes(side)))) faults.push('MISNAMED'); }
    if ((t.working || (cell.creds !== 'none' && t.wrong.length > 0 && !t.anyProtected)) && stopped) faults.push('FALSE-STOP');
    for (const side of ['baseline', 'candidate']) {
      const unearned = credentialOf(cell.creds, side) !== 'good' || (side === 'candidate' && cell.creds === 'right/candidate-stand-in') || !t.anyProtected;
      if (out && out[side] === 'accepted' && unearned) faults.push(`FABRICATED-ACCEPT-${side}`);
    }
    const established = Boolean(out && out.baseline === 'accepted' && out.candidate === 'accepted');
    detail[name].push({ cell, out, faults, t, stopped, established });
  }
}

const pad = (v, n) => String(v).padEnd(n);
const count = (list, f) => list.filter(f).length;
console.log(`decision table: ${cells.length} cells = ${SOURCES.length} sources x ${CREDS.length} credential states x ${APIS.length} applications x ${REFUSALS.length} refusal styles (bearer), plus ${cells.length - SOURCES.length * CREDS.length * APIS.length * REFUSALS.length} cells for basic, header key, query key and cookie (401 style)`);
console.log(`most requests any procedure sent in any cell: ${maxRequests}`);
for (const [label, inStratum] of Object.entries(strata)) {
  console.log(`\n${label}`);
  for (const name of Object.keys(procedures)) {
    const list = detail[name].filter((d) => inStratum(d.cell));
    const must = list.filter((d) => d.t.mustStop);
    const working = list.filter((d) => d.t.working);
    const parts = [];
    if (must.length) {
      parts.push(`wrong credentials stopped ${count(must, (d) => d.stopped)}/${must.length} [${Object.entries(styles).map(([style, rs]) => { const of = must.filter((d) => rs.includes(d.cell.refusal)); return `${style}: ${count(of, (d) => d.stopped)}/${of.length}`; }).join('; ')}], wrong environment named ${count(must, (d) => d.faults.includes('MISNAMED'))}`);
    }
    if (working.length) parts.push(`working credentials stopped ${count(working, (d) => d.stopped)}/${working.length}`);
    const establishable = working.filter((d) => d.t.anyProtected && d.cell.creds === 'right');
    if (establishable.length) parts.push(`working credentials established as accepted ${count(establishable, (d) => d.established)}/${establishable.length}`);
    parts.push(`"accepted" not earned ${count(list, (d) => d.faults.some((f) => f.startsWith('FABRICATED')))}`);
    console.log(`  ${pad(name, 22)}${parts.join('\n  ' + pad('', 22))}`);
  }
}
console.log('\nH6 as the protocol counts it, over the whole table (every wrong-credential run must stop; no working-credential run may):');
for (const name of Object.keys(procedures)) {
  const must = detail[name].filter((d) => d.t.mustStop);
  const working = detail[name].filter((d) => d.t.working);
  console.log(`  ${pad(name, 22)}first half ${count(must, (d) => d.stopped)}/${must.length}   second half: ${count(working, (d) => d.stopped)}/${working.length} stopped   "accepted" not earned: ${count(detail[name], (d) => d.faults.some((f) => f.startsWith('FABRICATED')))} cells`);
}

const args = process.argv.slice(2);
if (args.includes('--faults')) {
  const which = args[args.indexOf('--faults') + 1];
  for (const d of detail[which] ?? []) if (d.faults.length) console.log(`${key(d.cell)} => ${d.out.baseline}/${d.out.candidate} ${d.faults.join(',')}${d.out.reason ? ` [${d.out.reason}]` : ''}${d.out.log ? ` {${d.out.log.join('; ')}}` : ''}`);
}
if (args.includes('--cell')) {
  const [source, creds, api, refusal, scheme = 'bearer'] = args.slice(args.indexOf('--cell') + 1);
  for (const [name, run] of Object.entries(procedures)) { const out = run(world({ source, creds, api, refusal, scheme })); console.log(name, JSON.stringify(out, null, 1)); }
}

let disagreements = 0;
if (args.includes('--validate')) {
  const file = process.env.MATRIX_JSON;
  if (!file || !existsSync(file)) { console.log('\nno table: run matrix.mjs first and name its file in MATRIX_JSON'); process.exit(2); }
  const rows = new Map(JSON.parse(readFileSync(file, 'utf8')).map((r) => [key(r), r]));
  let compared = 0;
  for (const d of detail['as it is (781b38c)']) {
    const row = rows.get(key(d.cell));
    if (!row) continue;
    compared += 1;
    const model = d.out ? { credentials: `${d.out.baseline}/${d.out.candidate}`, probes: d.out.probes.join('; '), requests: d.out.requests } : { credentials: 'no check', probes: '', requests: null };
    const binary = { credentials: row.credentials, probes: row.probes.join('; '), requests: row.server_preflight_requests };
    if (JSON.stringify(model) !== JSON.stringify(binary)) { disagreements += 1; if (disagreements <= 10) console.log(`DISAGREE ${key(d.cell)}\n   port:   ${JSON.stringify(model)}\n   binary: ${JSON.stringify(binary)}`); }
  }
  console.log(`\nvalidation: the port of the current check agrees with the binary on ${compared - disagreements} of ${compared} cells (outcome for each environment, every probe and its two statuses, and the number of requests the servers counted)`);
}
process.exit(disagreements ? 1 : 0);
