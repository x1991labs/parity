// A separate transfer control on the same native application family. The planner
// receives only the export and goal. The reference checks below read SQLite.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execute } from '../differential/lib/engine.mjs';
import { application } from './native.mjs';

const [binary, output] = process.argv.slice(2);
assert(binary && output, 'usage: node tests/recipe-slice/transfer.mjs BINARY OUTPUT');
const binaryDigest = async () =>
  createHash('sha256')
    .update(await readFile(binary))
    .digest('hex');
const binaryHash = await binaryDigest();
const scratch = await mkdtemp(path.join(os.tmpdir(), 'parity-archive-'));
const recipe = path.join(scratch, 'archive.recipe.json');
const goal = { collection: 'archive_intakes', to: 'filed', related: { shelf: 'B-17', sealed: false } };

// The decoy shares a business value. Collection ids and record ids are
// generated afresh per installation. Enum order is reversed.
const migration = `
migrate((app) => {
  const boxes = new Collection({name: 'archive_boxes', type: 'base', listRule: '', viewRule: '',
    fields: [{name: 'shelf', type: 'text', required: true}, {name: 'sealed', type: 'bool'}]});
  app.save(boxes);
  for (const sealed of [true, false]) {
    const row = new Record(boxes);
    row.set('shelf', 'B-17');
    row.set('sealed', sealed);
    app.save(row);
  }
  app.save(new Collection({name: 'archive_intakes', type: 'base', viewRule: '',
    createRule: '@request.body.phase = "received"',
    updateRule: 'phase = "received" && @request.body.phase = "filed"',
    fields: [{name: 'box', type: 'relation', collectionId: boxes.id, required: true, maxSelect: 1},
      {name: 'phase', type: 'select', required: true, maxSelect: 1, values: ['filed', 'received']},
      {name: 'reviewOn', type: 'date'}, {name: 'caption', type: 'text', required: true}, {name: 'batchLabel', type: 'text', required: true}]}));
});`;

async function trial(mode) {
  const dir = path.join(scratch, mode);
  const servers = [];
  const databases = [];
  try {
    const environments = {};
    for (const side of mode === 'learn' ? ['baseline'] : ['baseline', 'candidate']) {
      const home = path.join(dir, side);
      await mkdir(path.join(home, 'migrations'), { recursive: true });
      await writeFile(path.join(home, 'migrations/1795968001_archive.js'), migration);
      const server = await application.start({ directory: home });
      servers.push(server);
      environments[side] = { url: server.origin, allow_mutations: true };
      const db = new DatabaseSync(path.join(home, 'data/data.db'));
      databases.push(db);
      db.exec(`CREATE TABLE history(action, subject, phase, box, caption, label);
        CREATE TRIGGER birth AFTER INSERT ON archive_intakes BEGIN
          INSERT INTO history VALUES ('created', NEW.id, NEW.phase, NEW.box, NEW.caption, NEW.batchLabel); END;
        CREATE TRIGGER moved AFTER UPDATE OF phase ON archive_intakes BEGIN
          INSERT INTO history VALUES ('updated', NEW.id, NEW.phase, NEW.box, NEW.caption, NEW.batchLabel); END;`);
      db.exec(
        "CREATE TRIGGER schedule AFTER INSERT ON archive_intakes BEGIN UPDATE archive_intakes SET reviewOn='2032-01-01 00:00:00.000Z' WHERE id=NEW.id; END",
      );
      if (mode === 'clock' && side === 'candidate') {
        db.exec(
          "CREATE TRIGGER reschedule AFTER UPDATE OF phase ON archive_intakes BEGIN UPDATE archive_intakes SET reviewOn='2032-01-01 00:00:01.000Z' WHERE id=NEW.id; END",
        );
      }
      if (mode === 'collision' && side === 'candidate') {
        // An ordinary business value now equals an actual bound id.
        db.exec(
          'CREATE TRIGGER overwrite AFTER UPDATE OF phase ON archive_intakes BEGIN UPDATE archive_intakes SET batchLabel=NEW.box WHERE id=NEW.id; END',
        );
      }
    }
    if (mode === 'learn') {
      const rows = databases[0]
        .prepare("SELECT name,id,type,fields FROM _collections WHERE name IN ('archive_boxes','archive_intakes')")
        .all();
      const schema = rows.map((row) => ({ ...row, fields: JSON.parse(row.fields) }));
      await writeFile(path.join(dir, 'schema.json'), JSON.stringify(schema));
      await writeFile(path.join(dir, 'goal.json'), JSON.stringify(goal));
    }
    await writeFile(path.join(dir, 'parity.yaml'), JSON.stringify({ version: 1, environments }));
    const args =
      mode === 'learn'
        ? ['recipe', 'learn', '--schema', 'schema.json', '--goal', 'goal.json', '--recipe', recipe]
        : ['recipe', 'compare', '--recipe', recipe];
    const result = await execute(path.resolve(binary), args, dir);
    assert.equal(result.code, { collision: 1, clock: 4 }[mode] ?? 0, result.stdout + result.stderr);
    const evidence = databases.map((db) => {
      const events = db.prepare('SELECT * FROM history ORDER BY rowid').all();
      assert.deepEqual(
        events.map((e) => e.phase),
        ['received', 'filed'],
      );
      assert.equal(events[0].subject, events[1].subject);
      const row = db
        .prepare('SELECT i.*, b.shelf, b.sealed FROM archive_intakes i JOIN archive_boxes b ON b.id=i.box')
        .get();
      assert.equal(row.id, events[0].subject);
      assert.equal(row.box, events[0].box);
      assert.equal(row.shelf, 'B-17');
      assert.equal(row.sealed, 0);
      assert.equal(row.phase, 'filed');
      assert.equal(row.caption, events[0].caption);
      return { events, row };
    });
    for (const [index, side] of evidence.entries()) {
      const corrupted = mode === 'collision' && index === 1;
      assert.equal(side.row.batchLabel === side.events[0].label, !corrupted);
      if (corrupted) assert.equal(side.row.batchLabel, side.row.box);
    }
    if (mode === 'clock') {
      assert.equal(evidence[0].row.reviewOn, '2032-01-01 00:00:00.000Z');
      assert.equal(evidence[1].row.reviewOn, '2032-01-01 00:00:01.000Z');
      assert.match(result.stdout, /Unresolved date observations for reviewOn/);
    }
    if (mode === 'collision') assert.match(result.stdout, /read_after\.batchLabel/);
    return { mode, exit: result.code, ms: result.ms, terminal: result.stdout.trim(), evidence };
  } finally {
    for (const db of databases) db.close();
    await Promise.all(servers.map((s) => s.close()));
  }
}

try {
  const runs = [];
  for (const mode of ['learn', 'clean', 'collision', 'clock']) runs.push(await trial(mode));
  const frozen = JSON.parse(await readFile(recipe));
  assert.equal(await binaryDigest(), binaryHash);
  await writeFile(output, JSON.stringify({ binary: binaryHash, recipe: frozen.sha256, runs }, null, 2) + '\n');
  console.log(runs.map((r) => ({ mode: r.mode, exit: r.exit, ms: r.ms })));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
