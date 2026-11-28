/** Review: exact-scope classification, prior hints, permissions, audit. */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { query } from '../src/server/db.ts';
import {
  actor,
  call,
  colleague,
  difference,
  ingest,
  makeReport,
  resetDb,
  scenario,
  setPlan,
  setRoleOverride,
  shutdown,
  step,
  workspace,
  type Actor,
  type ReportOptions,
} from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

async function setup(plan: 'free' | 'pro' | 'team' = 'team') {
  const ws = await workspace(plan);
  const run = async (options: ReportOptions = {}): Promise<string> => {
    const res = await ingest(ws.token.secret, makeReport(options));
    if (res.status !== 201) throw new Error(JSON.stringify(res.body));
    return res.body.run.id;
  };
  const base = `/api/orgs/${ws.org}/runs`;
  const put = (who: Actor, runId: string, body: unknown) => call('PUT', `${base}/${runId}/reviews`, { cookie: who.cookie, body });
  const bulk = (who: Actor, runId: string, items: unknown[]) => call('PUT', `${base}/${runId}/reviews/bulk`, { cookie: who.cookie, body: { items } });
  const reviews = (runId: string) => call('GET', `${base}/${runId}/reviews`, { cookie: ws.admin.cookie });
  const detail = async (runId: string, scenarioId = 'get-order') => {
    const r = await call('GET', `${base}/${runId}`, { cookie: ws.admin.cookie });
    const row = r.body.scenarios.find((s: any) => s.scenario_id === scenarioId);
    return (await call('GET', `${base}/${runId}/scenarios/${row.id}`, { cookie: ws.admin.cookie })).body;
  };
  return { ...ws, run, put, bulk, reviews, detail, base };
}

const item = (difference_id: string, classification: string, extra: Record<string, unknown> = {}) => ({ scenario_id: 'get-order', difference_id, classification, ...extra });

describe('classification scope', () => {
  test('a classification applies to its run and to a re-run with the identical scope', async () => {
    const t = await setup();
    const first = await t.run();
    const res = await t.put(t.admin, first, item('d1', 'intentional', { note: 'new tax rule' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [{ scenario_id: 'get-order', difference_id: 'd1', classification: 'intentional', changed: true }],
      rollup: { total: 2, unreviewed: 1, regression: 0, intentional: 1, nondeterministic: 0 },
    });
    // Same revisions, same configuration, a new run of the same pipeline.
    const rerun = await t.run();
    const state = (await t.detail(rerun)).reviews;
    expect(state.d1).toMatchObject({ classification: 'intentional', review: { note: 'new tax rule', reviewed_by: { id: t.admin.userId, email: t.admin.email } }, prior: [] });
    expect(state.d2).toMatchObject({ classification: 'unreviewed', review: null, prior: [] });
    expect((await t.reviews(rerun)).body.rollup).toMatchObject({ total: 2, unreviewed: 1, intentional: 1 });
  });

  test.each([
    ['candidate revision', { candidateRevision: 'cand-2' }, ['candidate_revision']],
    ['baseline revision', { baselineRevision: 'base-2' }, ['baseline_revision']],
    ['comparison configuration', { fingerprint: 'cfg-bbbb' }, ['config_fingerprint']],
    ['missing candidate revision', { candidateRevision: null }, ['candidate_revision']],
    ['everything', { baselineRevision: 'b9', candidateRevision: 'c9', fingerprint: 'cfg-zzzz' }, ['baseline_revision', 'candidate_revision', 'config_fingerprint']],
  ] as [string, ReportOptions, string[]][])('never carries over to a different %s; the earlier one is only a prior hint', async (_name, change, differs) => {
    const t = await setup();
    const first = await t.run();
    await t.put(t.admin, first, item('d1', 'regression', { note: 'broke totals' }));
    const other = await t.run(change);
    const state = (await t.detail(other)).reviews;
    expect(state.d1.classification).toBe('unreviewed');
    expect(state.d1.review).toBeNull();
    expect(state.d1.prior).toHaveLength(1);
    expect(state.d1.prior[0]).toMatchObject({ classification: 'regression', note: 'broke totals', baseline_revision: 'base-1', candidate_revision: 'cand-1', config_fingerprint: 'cfg-aaaa', differs });
    expect(state.d2.prior).toEqual([]);
    const list = await t.reviews(other);
    expect(list.body.reviews).toEqual([]);
    expect(list.body.rollup).toMatchObject({ total: 2, unreviewed: 2 });
    const run = await call('GET', `${t.base}/${other}`, { cookie: t.admin.cookie });
    expect(run.body.review).toMatchObject({ unreviewed: 2, regression: 0 });
    // Classifying in the new scope does not touch the old one.
    await t.put(t.admin, other, item('d1', 'intentional'));
    expect((await t.detail(first)).reviews.d1.classification).toBe('regression');
    expect((await t.detail(other)).reviews.d1.classification).toBe('intentional');
    expect(await query('SELECT 1 FROM parity.reviews')).toHaveLength(2);
  });

  test('missing revisions are the empty string on both sides: they match each other and nothing else', async () => {
    const t = await setup();
    const bare = await t.run({ baselineRevision: null, candidateRevision: null });
    await t.put(t.admin, bare, item('d1', 'nondeterministic'));
    const bareAgain = await t.run({ baselineRevision: null, candidateRevision: null });
    expect((await t.detail(bareAgain)).reviews.d1.classification).toBe('nondeterministic');
    const withRevisions = await t.run();
    const state = (await t.detail(withRevisions)).reviews.d1;
    expect(state.classification).toBe('unreviewed');
    expect(state.prior[0]).toMatchObject({ baseline_revision: null, candidate_revision: null, differs: ['baseline_revision', 'candidate_revision'] });
    expect((await t.reviews(bare)).body.scope).toEqual({ project_id: t.project.id, baseline_revision: null, candidate_revision: null, config_fingerprint: 'cfg-aaaa' });
  });

  test('never carries to another difference, another scenario, or another project', async () => {
    const t = await setup();
    const scenarios = [
      scenario('get-order', [step('get', [difference('d1'), difference('d2')])]),
      scenario('other-scenario', [step('get', [difference('d1')])]), // same difference id, different scenario
    ];
    const run = await t.run({ scenarios });
    await t.put(t.admin, run, item('d1', 'intentional'));
    expect((await t.detail(run, 'get-order')).reviews).toMatchObject({ d1: { classification: 'intentional' }, d2: { classification: 'unreviewed', prior: [] } });
    expect((await t.detail(run, 'other-scenario')).reviews.d1).toMatchObject({ classification: 'unreviewed', prior: [] });
    const r = await call('GET', `${t.base}/${run}`, { cookie: t.admin.cookie });
    expect(r.body.scenarios.map((s: any) => s.review)).toEqual([
      { total: 2, unreviewed: 1, regression: 0, intentional: 1, nondeterministic: 0 },
      { total: 1, unreviewed: 1, regression: 0, intentional: 0, nondeterministic: 0 },
    ]);
    // An identical report in another project of the same organisation: nothing applies, no hints.
    const second = await call('POST', `/api/orgs/${t.org}/projects`, { cookie: t.admin.cookie, body: { name: 'second' } });
    const token = (await call('POST', `/api/orgs/${t.org}/projects/${second.body.project.id}/tokens`, { cookie: t.admin.cookie, body: { name: 'ci' } })).body.secret;
    const elsewhere = (await ingest(token, makeReport({ scenarios }))).body.run.id;
    expect((await t.detail(elsewhere)).reviews.d1).toMatchObject({ classification: 'unreviewed', prior: [] });
  });

  test('a difference that is not part of the run cannot be classified', async () => {
    const t = await setup();
    const run = await t.run();
    const res = await t.put(t.admin, run, item('d-unknown', 'intentional'));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('difference_not_found');
    expect((await t.put(t.admin, run, { scenario_id: 'list-orders', difference_id: 'd1', classification: 'intentional' })).status).toBe(404);
    expect((await t.put(t.admin, run, item('d1', 'approved'))).status).toBe(400);
    expect(await query('SELECT 1 FROM parity.reviews')).toHaveLength(0);
  });

  test('prior hints are capped and ordered newest first; the exact match is never hidden by them', async () => {
    const t = await setup();
    for (let i = 0; i < 7; i++) {
      const run = await t.run({ candidateRevision: `old-${i}` });
      await t.put(t.admin, run, item('d1', 'intentional', { note: `n${i}` }));
    }
    const current = await t.run();
    await t.put(t.admin, current, item('d1', 'regression'));
    const state = (await t.detail(current)).reviews.d1;
    expect(state.classification).toBe('regression');
    expect(state.prior).toHaveLength(5);
    expect(state.prior[0].note).toBe('n6');
  });
});

describe('changing classifications', () => {
  test('update, clear and idempotent repeats; one row per scope', async () => {
    const t = await setup();
    const run = await t.run();
    await t.put(t.admin, run, item('d1', 'regression', { note: 'first' }));
    const same = await t.put(t.admin, run, item('d1', 'regression', { note: 'first' }));
    expect(same.body.results[0].changed).toBe(false);
    const updated = await t.put(t.admin, run, item('d1', 'intentional'));
    expect(updated.body.results[0]).toMatchObject({ classification: 'intentional', changed: true });
    // The note is kept when not supplied.
    expect((await t.detail(run)).reviews.d1.review.note).toBe('first');
    expect(await query('SELECT 1 FROM parity.reviews')).toHaveLength(1);
    const cleared = await t.put(t.admin, run, item('d1', 'unreviewed'));
    expect(cleared.body.rollup.unreviewed).toBe(2);
    expect(await query('SELECT 1 FROM parity.reviews')).toHaveLength(0);
    expect((await t.put(t.admin, run, item('d1', 'unreviewed'))).body.results[0].changed).toBe(false);
  });

  test('bulk is all-or-nothing', async () => {
    const t = await setup();
    const run = await t.run();
    const ok = await t.bulk(t.admin, run, [item('d1', 'intentional'), item('d2', 'nondeterministic')]);
    expect(ok.body.rollup).toEqual({ total: 2, unreviewed: 0, regression: 0, intentional: 1, nondeterministic: 1 });
    const bad = await t.bulk(t.admin, run, [item('d1', 'regression'), item('missing', 'regression')]);
    expect(bad.status).toBe(404);
    expect((await t.detail(run)).reviews.d1.classification).toBe('intentional');
    expect((await t.bulk(t.admin, run, [])).status).toBe(400);
    expect((await t.bulk(t.admin, run, Array.from({ length: 1001 }, () => item('d1', 'regression')))).status).toBe(400);
  });

  test('two reviewers racing on the same difference leave exactly one row', async () => {
    const t = await setup();
    const other = await colleague(t.admin);
    const run = await t.run();
    const results = await Promise.all([t.put(t.admin, run, item('d1', 'regression')), t.put(other, run, item('d1', 'intentional'))]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await query('SELECT 1 FROM parity.reviews')).toHaveLength(1);
  });

  test('every change is audited with before and after; no-ops are not', async () => {
    const t = await setup();
    const run = await t.run();
    await t.put(t.admin, run, item('d1', 'regression', { note: 'why' }));
    await t.put(t.admin, run, item('d1', 'regression', { note: 'why' }));
    await t.put(t.admin, run, item('d1', 'intentional'));
    await t.put(t.admin, run, item('d1', 'unreviewed'));
    const audit = await call('GET', `/api/orgs/${t.org}/audit`, { cookie: t.admin.cookie });
    const entries = audit.body.entries.filter((e: any) => e.action === 'review.set').reverse();
    expect(entries.map((e: any) => [e.metadata.before, e.metadata.after])).toEqual([
      [{ classification: 'unreviewed', note: '' }, { classification: 'regression', note: 'why' }],
      [{ classification: 'regression', note: 'why' }, { classification: 'intentional', note: 'why' }],
      [{ classification: 'intentional', note: 'why' }, { classification: 'unreviewed', note: '' }],
    ]);
    expect(entries[0]).toMatchObject({
      actor: { user_id: t.admin.userId, email: t.admin.email, token_id: null },
      target: { type: 'difference', id: 'd1' },
      project_id: t.project.id,
      metadata: { run_id: run, scenario_id: 'get-order', scope: { baseline_revision: 'base-1', candidate_revision: 'cand-1', config_fingerprint: 'cfg-aaaa' } },
    });
  });
});

describe('who may review', () => {
  test('free: nobody (402 pro). pro: admins only (members 402 team). team: admins and members. viewers never.', async () => {
    const t = await setup('free');
    const member = await colleague(t.admin);
    const viewer = await colleague(t.admin);
    await setRoleOverride(t.org, viewer.userId, 'viewer');
    const run = await t.run();
    const attempt = async (who: Actor) => {
      const res = await t.put(who, run, item('d1', 'intentional'));
      return res.status === 402 ? `402:${res.body.error.required_plan}` : String(res.status);
    };
    const canReview = async (who: Actor) => (await call('GET', `${t.base}/${run}`, { cookie: who.cookie })).body.can_review;

    expect([await attempt(t.admin), await attempt(member), await attempt(viewer)]).toEqual(['402:pro', '402:pro', '403']);
    expect([await canReview(t.admin), await canReview(member), await canReview(viewer)]).toEqual([false, false, false]);
    await setPlan(t.org, 'pro');
    expect([await attempt(t.admin), await attempt(member), await attempt(viewer)]).toEqual(['200', '402:team', '403']);
    expect([await canReview(t.admin), await canReview(member), await canReview(viewer)]).toEqual([true, false, false]);
    await setPlan(t.org, 'team');
    expect([await attempt(t.admin), await attempt(member), await attempt(viewer)]).toEqual(['200', '200', '403']);
    expect([await canReview(t.admin), await canReview(member), await canReview(viewer)]).toEqual([true, true, false]);
    // Everyone can still read.
    expect((await call('GET', `${t.base}/${run}/reviews`, { cookie: viewer.cookie })).status).toBe(200);
  });

  test("another organisation cannot classify, even knowing every id", async () => {
    const t = await setup();
    const run = await t.run();
    const outsider = await actor();
    await setPlan(outsider.orgId, 'team');
    expect((await t.put(outsider, run, item('d1', 'intentional'))).status).toBe(404);
    expect((await call('PUT', `/api/orgs/${outsider.orgId}/runs/${run}/reviews`, { cookie: outsider.cookie, body: item('d1', 'intentional') })).status).toBe(404);
    expect(await query('SELECT 1 FROM parity.reviews')).toHaveLength(0);
  });
});

describe('reading a run in slices', () => {
  test('?limit returns the first rows by position, says so, and keeps the whole-run rollup', async () => {
    const t = await setup();
    // Five scenarios; the only one with differences is the last, outside the slice.
    const scenarios = [
      ...Array.from({ length: 4 }, (_, i) => scenario(`plain-${i}`, [step('get')])),
      scenario('get-order', [step('get', [difference('d1'), difference('d2', { path: '$.currency' })])]),
    ];
    const run = await t.run({ scenarios });

    const full = (await call('GET', `${t.base}/${run}`, { cookie: t.admin.cookie })).body;
    expect(full.scenarios.map((s: any) => s.scenario_id)).toEqual(['plain-0', 'plain-1', 'plain-2', 'plain-3', 'get-order']);
    expect(full.scenarios_truncated).toBe(false);
    expect(full.scenarios[4].review).toEqual({ total: 2, unreviewed: 2, regression: 0, intentional: 0, nondeterministic: 0 });
    expect(full.scenarios[0].review).toBeNull();

    const slice = (await call('GET', `${t.base}/${run}?limit=2`, { cookie: t.admin.cookie })).body;
    expect(slice.scenarios.map((s: any) => s.scenario_id)).toEqual(['plain-0', 'plain-1']);
    expect(slice.scenarios_truncated).toBe(true);
    expect(slice.scenarios[0].id).toBe(full.scenarios[0].id);
    expect(slice.review).toEqual(full.review);
    expect(slice.review.total).toBe(2);

    // A limit that covers the run is not a truncation; nonsense limits mean "everything".
    expect((await call('GET', `${t.base}/${run}?limit=5`, { cookie: t.admin.cookie })).body.scenarios_truncated).toBe(false);
    for (const bad of ['0', '-3', 'abc']) {
      expect((await call('GET', `${t.base}/${run}?limit=${bad}`, { cookie: t.admin.cookie })).body.scenarios).toHaveLength(5);
    }
  });
});
