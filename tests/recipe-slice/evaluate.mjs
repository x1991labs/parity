// Development only. Reuse the original native service and the permanent CLI harness.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execute } from '../differential/lib/engine.mjs';

const [arm, bin, output, repeats = '20'] = process.argv.slice(2);
assert(['generated', 'authored', 'recipe'].includes(arm) && bin && output && /^[1-9]\d*$/.test(repeats),
  'usage: node tests/recipe-slice/evaluate.mjs generated|authored|recipe BINARY OUTPUT [clean-pairs]');
const binary = path.resolve(bin);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const study = '3683bd2f3e2604d65686d7c418e2e93bec8110f8';
async function moduleAt(file) {
  const src = execFileSync('git', ['show', study + ':research/adaptive/heldout/' + file]);
  return import('data:text/javascript;base64,' + src.toString('base64'));
}
const { default: application } = await moduleAt('pocketbase.mjs');
const { openapi } = await moduleAt('native.mjs');
const catalog = application.trial.catalog;
const projected = openapi(catalog);
const paths = {};
for (const op of catalog) Object.assign(paths[op.path] ??= {}, projected.paths['/fixture/' + op.id + op.path]);
const spec = { ...projected, paths };
const [list, create, update, read] = catalog;
const authored = { name: 'Complete the selected equipment checkout', steps: [
  { id: 'list', request: { method: 'GET', path: list.path, query: list.query }, extract: { equipment: '$.items[0].id' } },
  { id: 'create', request: { method: 'POST', path: create.path, body: { ...create.body, equipment: '{{equipment}}' }, query: create.query }, extract: { record: '$.id' } },
  { id: 'update', request: { method: 'PATCH', path: update.path.replace('{checkout_id}', '{{record}}'), query: update.query, body: update.body } },
  { id: 'read', request: { method: 'GET', path: read.path.replace('{checkout_id}', '{{record}}'), query: read.query } },
].map(s => ({ ...s, compare: s.id === 'read', expect: { status: 200 } })) };
const goal = { collection: 'parity_checkouts', to: 'checked_out', related: { code: 'STUDIO-7', active: true } };
const faults = { status: "status='requested'", equipment: "equipment=(SELECT id FROM parity_equipment WHERE active=0)", title: "title='damaged'" };

function install(db, side, fault) {
  if (side === 'candidate') db.exec("UPDATE parity_equipment SET id=CASE WHEN active THEN 'candidateact001' ELSE 'candidatearc001' END");
  db.exec(`CREATE TABLE audit(kind, subject, equipment, title, status);
    CREATE TRIGGER birth AFTER INSERT ON parity_checkouts BEGIN
      INSERT INTO audit VALUES ('create',NEW.id,NEW.equipment,NEW.title,NEW.status); END;
    CREATE TRIGGER transition_attempt AFTER UPDATE OF status ON parity_checkouts WHEN OLD.status='requested' AND NEW.status='checked_out' BEGIN
      INSERT INTO audit VALUES ('transition',NEW.id,NEW.equipment,NEW.title,NEW.status);
      ${fault ? 'UPDATE parity_checkouts SET ' + faults[fault] + ' WHERE id=NEW.id;' : ''} END;`);
}
function snapshot(db) {
  const trace = db.prepare('SELECT * FROM audit ORDER BY rowid').all();
  const rows = db.prepare('SELECT c.id,c.title,c.status,e.code,e.active FROM parity_checkouts c LEFT JOIN parity_equipment e ON e.id=c.equipment').all();
  const eligible = db.prepare("SELECT id FROM parity_equipment WHERE active=1 AND code='STUDIO-7'").get();
  const first = trace.find(e => e.kind === 'create' && e.status === 'requested' && e.equipment === eligible?.id);
  const row = rows.find(r => r.id === first?.subject);
  const transitioned = !!first && trace.some(e => e.kind === 'transition' && e.subject === first.subject);
  return { trace, rows, eligible: eligible?.id, transitioned, complete: transitioned && row?.code === 'STUDIO-7'
    && row.active === 1 && row.status === 'checked_out' && row.title === first.title };
}
const scratch = await mkdtemp(path.join(os.tmpdir(), 'parity-schema-slice-'));
const recipe = path.join(scratch, 'frozen.json');
const runs = [];
let learning;
async function trial(mode, index) {
  const start = performance.now();
  const dir = await mkdtemp(path.join(scratch, 'pair-'));
  const apps = [], databases = {};
  try {
    const envs = {};
    for (const side of mode === 'learn' ? ['baseline'] : ['baseline','candidate']) {
      const d = path.join(dir, side);
      await mkdir(d);
      const app = await application.start({ directory: d });
      apps.push(app);
      envs[side] = { url: app.origin, allow_mutations: true };
      const db = new DatabaseSync(path.join(d, 'data', 'data.db'));
      databases[side] = db;
      install(db, side, side === 'candidate' && Object.hasOwn(faults,mode) ? mode : null);
      if (mode === 'missing' && side === 'candidate') db.exec('UPDATE parity_equipment SET active=0');
    }
    const config = { version: 1, environments: envs, report: { include_unchanged_bodies: true }, execution: {
      concurrency: 1, mutating_concurrency: 1, nondeterminism_check: 'off', preflight: false
    }, sources: arm === 'recipe' ? [] : [ arm === 'generated' ? { openapi: 'source.json' } : { workflows: 'source.json' } ] };
    await writeFile(path.join(dir, 'source.json'), JSON.stringify(arm === 'generated' ? spec : authored));
    await writeFile(path.join(dir,'parity.yaml'), JSON.stringify(config));
    const schema = databases.baseline.prepare("SELECT id,name,type,fields FROM _collections WHERE name IN ('parity_equipment','parity_checkouts') ORDER BY name").all()
      .map(row => ({...row, fields: JSON.parse(row.fields)}));
    await writeFile(path.join(dir,'collections.json'), JSON.stringify(schema));
    await writeFile(path.join(dir,'goal.json'), JSON.stringify(goal));
    const invoke = () => execute(binary, arm !== 'recipe' ? ['compare','--quiet'] : mode === 'learn' ?
      ['recipe','learn','--schema','collections.json','--goal','goal.json','--recipe',recipe] :
      ['recipe','compare','--recipe',recipe], dir);
    const inv = await invoke();
    if (mode === 'learn') {
      assert.equal(inv.code, 0, inv.stderr + inv.stdout);
      const state = snapshot(databases.baseline);
      assert(state.complete);
      return { ms: inv.ms, totalMs: Math.round(performance.now()-start), state, sha256: sha(await readFile(recipe)) };
    }
    const measured = mode === 'drift' ? await invoke() : inv;
    const report = arm === 'recipe' ? JSON.parse(measured.stdout) :
      JSON.parse(await readFile(path.join(dir,'.parity','report.json'),'utf8'));
    if (process.env.PARITY_SLICE_RAW) await writeFile(path.join(process.env.PARITY_SLICE_RAW,arm+'-'+mode+'-'+index+'.json'),JSON.stringify(report));
    const db = Object.fromEntries(Object.entries(databases).map(([key,val]) => [key,snapshot(val)]));
    let signals, outcomes, reached;
    if (arm === 'recipe') {
      outcomes = [report.outcome];
      signals = report.differences.map(d => d.field);
      reached = report.baseline?.receipts ?? [];
    } else {
      outcomes = report.scenarios.map(s=>s.outcome);
      const steps = report.scenarios.flatMap(s=>s.steps);
      reached = steps.filter(s => s.baseline?.response?.status === 200 && s.candidate?.response?.status === 200)
        .map(s => s.baseline.request.method + ' ' + new URL(s.baseline.request.url).pathname.replace(/(\/records)\/[^/]+$/, '$1/{id}'));
      signals = steps.filter(s=>s.id==='read' || s.baseline?.request?.method==='GET')
        .flatMap(s=>(s.differences ?? []).filter(d=>d.kind!=='status').map(d=>d.path));
    }
    const hasEvidence = arm === 'recipe' ? report.outcome === 'equivalent' && report.candidate?.receipts?.some(r=>r.stage==='read_after' && r.status===200) :
      report.scenarios.some(s=>s.steps.some(t=>t.baseline?.request?.method==='GET' &&
        ['baseline','candidate'].every(side => db[side].rows.some(row=>t[side]?.request?.url.split('?')[0].endsWith('/'+row.id)) &&
          t[side]?.response?.body?.expand?.equipment?.code==='STUDIO-7' && t[side]?.response?.body?.status==='checked_out')));
    const applied = Object.hasOwn(faults,mode) && db.candidate.transitioned;
    const expects = { status: ['status','$.status'], title: ['title','$.title'], equipment: ['equipment','$.expand.equipment.code'] };
    return { mode, index, exit: measured.code, ms: measured.ms, totalMs: Math.round(performance.now()-start),
      outcomes, signals, reached, applied, db, workflow: !!hasEvidence && db.baseline.complete && db.candidate.complete,
      targeted: applied && db.baseline.complete && !db.candidate.complete && measured.code===1 && expects[mode].some(f=>signals.includes(f)),
      ...(arm==='recipe' ? {report} : {}) };
  } finally {
    for (const db of Object.values(databases)) db.close();
    await Promise.all(apps.map(app=>app.close()));
    await rm(dir,{recursive:true,force:true});
  }
}
try {
  if (arm==='recipe') learning = await trial('learn',0);
  for (let i=0;i<Number(repeats);i++) runs.push(await trial('clean',i));
  for (const mode of Object.keys(faults)) runs.push(await trial(mode,0));
  if (arm==='recipe') for (const mode of ['drift','missing']) runs.push(await trial(mode,0));
  const quiet = runs.filter(r=>r.mode==='clean').every(r=>r.exit===0 && r.workflow && !r.outcomes.includes('changed'));
  const summary = { arm, cleanPairs: Number(repeats), verifiedClean: runs.filter(r=>r.mode==='clean' && r.workflow).length,
    cleanAlerts: runs.filter(r=>r.mode==='clean' && r.exit!==0).length,
    cleanChanged: runs.filter(r=>r.mode==='clean').flatMap(r=>r.outcomes).filter(o=>o==='changed').length,
    qualified: quiet ? runs.filter(r=>r.targeted).length : 0, applied: runs.filter(r=>r.applied).length };
  await writeFile(output, JSON.stringify({ summary, fixture: study, binary: sha(await readFile(binary)), learning, runs },null,2)+'\n');
  console.log(summary);
} finally { await rm(scratch,{recursive:true,force:true}); }
