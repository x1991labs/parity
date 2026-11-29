// express-pouchdb installs process-wide plugins. Each side has its own process
// and adapter, while the independent judge reads the PouchDB store over IPC.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';

const [tools, directory] = process.argv.slice(2);
const require = createRequire(path.join(tools, 'package.json'));
const Pouch = require('pouchdb-core')
  .plugin(require('pouchdb-adapter-memory'))
  .defaults({ adapter: 'memory', prefix: directory + '/' });
const app = require('express-pouchdb')(Pouch, {
  mode: 'minimumForPouchDB',
  logPath: path.join(directory, 'pouch.log'),
});
const db = new Pouch('transfer_cases');
await db.info();
const server = createServer(app);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
process.send({ url: 'http://127.0.0.1:' + server.address().port });
process.on('message', async ({ command, id, seq }) => {
  try {
    let value;
    if (command === 'reset') {
      const rows = (await db.allDocs({ include_docs: true })).rows;
      if (rows.length) {
        const removed = await db.bulkDocs(rows.map((r) => ({ _id: r.id, _rev: r.doc._rev, _deleted: true })));
        assert(removed.every((r) => r.ok));
      }
      assert.equal((await db.allDocs()).total_rows, 0);
    } else if (command === 'observe') {
      const rows = (await db.allDocs({ include_docs: true })).rows;
      const doc = rows.find((r) => r.id === id)?.doc;
      value = { found: Boolean(doc), count: rows.length, key: doc?.title, value: doc?.stage };
    } else if (command === 'fault') {
      const doc = await db.get(id);
      await db.put({ ...doc, stage: 'draft' });
    } else {
      throw new Error('Unknown command');
    }
    process.send({ seq, value });
  } catch (err) {
    process.send({ seq, error: String(err) });
  }
});
process.on('disconnect', () => process.exit());
