import assert from 'node:assert/strict';
import { referenceGraph } from './graph.mjs';
import { spawn, fork } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export const tools = process.env.PARITY_TRANSFER_TOOLS || path.join(homedir(), '.cache/parity-transfer/native-tools');
const host = '127.0.0.1';
const origin = (port) => 'http://' + host + ':' + port;

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return origin(server.address().port);
}
async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}
async function port() {
  const probe = tcpServer();
  const url = await listen(probe);
  await closeServer(probe);
  return Number(new URL(url).port);
}

export async function request(url, method = 'GET', body, headers = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = text;
  }
  return { status: response.status, type: response.headers.get('content-type'), text, value };
}
async function ok(url, method, body, headers) {
  const response = await request(url, method, body, headers);
  assert(
    response.status >= 200 && response.status < 300,
    method + ' ' + url + ' ' + response.status + ' ' + response.text.slice(0, 200),
  );
  return response.value;
}

async function launch(bin, args, url, dir) {
  const child = spawn(bin, args, {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, NO_COLOR: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let error = '';
  child.stderr.on('data', (d) => {
    error = (error + d).slice(-1400);
  });
  const closed = once(child, 'exit');
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2200);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  try {
    for (let i = 0; i < 250; i++) {
      if (child.exitCode !== null || child.signalCode) throw new Error('Native service exited. ' + error);
      try {
        if ((await request(url)).status === 200) return stop;
      } catch {}
      await delay(80);
    }
    throw new Error('Native service did not become ready at ' + url + '. ' + error);
  } catch (err) {
    await stop();
    throw err;
  }
}

const title = 'Parity transfer case';
const collection = 'transfer_catalog';
const pouchName = 'transfer_cases';
const stub = (body) => ({ responses: [{ is: { statusCode: 200, body } }] });
const stage = 'approved';

async function startPouch(dir) {
  const child = fork(new URL('./pouch-worker.mjs', import.meta.url), [tools, dir], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    execArgv: [],
    env: { PATH: process.env.PATH, HOME: dir, NO_COLOR: '1' },
  });
  const exited = once(child, 'exit');
  const [ready] = await Promise.race([
    once(child, 'message'),
    exited.then(() => {
      throw new Error('PouchDB worker exited before startup');
    }),
  ]);
  let seq = 0;
  async function invoke(command, id) {
    const pending = once(child, 'message');
    child.send({ command, id, seq: ++seq });
    const [result] = await Promise.race([
      pending,
      exited.then(() => {
        throw new Error('PouchDB worker exited');
      }),
    ]);
    assert.equal(result.seq, seq);
    if (result.error) throw new Error(result.error);
    return result.value;
  }
  return {
    url: ready.url,
    headers: {},
    mutation: 'PUT',
    field: 'stage',
    reset: () => invoke('reset'),
    async demo(send) {
      const created = await send('POST', '/' + pouchName, { title, stage: 'draft' });
      const item = '/' + pouchName + '/' + created.id;
      const before = await send('GET', item);
      await send('PUT', item, { _rev: before._rev, title, stage });
      await send('GET', item);
    },
    subject(log) {
      return log.find((r) => r.method === 'POST' && r.path === '/' + pouchName && r.status === 201)?.result?.id;
    },
    expected(id, log) {
      const item = '/' + pouchName + '/' + id;
      return stages(log, [
        ['POST', '/' + pouchName],
        ['GET', item],
        ['PUT', item],
        ['GET', item],
      ]);
    },
    observe: (id) => invoke('observe', id),
    shouldFault(trace) {
      return trace.method === 'PUT' && trace.sent?.stage === stage && trace.status === 201;
    },
    fault: (id) => invoke('fault', id),
    initial: 'draft',
    goal: stage,
    damaged: 'draft',
    async close() {
      child.disconnect();
      await exited;
    },
  };
}
async function startTypesense(dir, graph = false) {
  const url = origin(await port());
  const apiKey = 'native-fixture-' + path.basename(dir);
  const headers = { 'X-TYPESENSE-API-KEY': apiKey };
  const data = path.join(dir, 'data');
  await mkdir(data);
  const stop = await launch(
    path.join(tools, 'typesense-server'),
    [
      '--data-dir',
      data,
      '--api-key',
      apiKey,
      '--api-address',
      host,
      '--api-port',
      new URL(url).port,
      '--peering-address',
      host,
      '--peering-port',
      String(await port()),
      '--thread-pool-size',
      '2',
      '--analytics-dir',
      path.join(dir, 'analytics'),
      '--memory-used-max-percentage',
      '100',
      '--disk-used-max-percentage',
      '100',
    ],
    url + '/health',
    dir,
  );
  if (graph) return referenceGraph(url, headers, stop, request, ok, stages);
  const docs = '/collections/' + collection + '/documents';
  return {
    url,
    headers,
    mutation: 'PATCH',
    field: 'copies',
    initial: 2,
    goal: 7,
    damaged: 6,
    async reset(role) {
      const deleted = await request(url + '/collections/' + collection, 'DELETE', undefined, headers);
      assert([200, 404].includes(deleted.status), deleted.text);
      await ok(
        url + '/collections',
        'POST',
        {
          name: collection,
          fields: [
            { name: 'title', type: 'string' },
            { name: 'copies', type: 'int32' },
          ],
        },
        headers,
      );
      const count = role === 'candidate' ? 4 : role === 'baseline' ? 2 : 1;
      for (let i = 0; i < count; i++) {
        const row = await ok(url + docs, 'POST', { title: 'Temporary reserved record', copies: 0 }, headers);
        await ok(url + docs + '/' + row.id, 'DELETE', undefined, headers);
      }
    },
    async demo(send) {
      const created = await send('POST', docs, { title, copies: 2 });
      const item = docs + '/' + created.id;
      await send('GET', item);
      await send('PATCH', item, { copies: 7 });
      await send('GET', item);
    },
    subject(log) {
      return log.find((r) => r.method === 'POST' && r.path === docs && r.status === 201)?.result?.id;
    },
    expected(id, log) {
      const item = docs + '/' + id;
      return stages(log, [
        ['POST', docs],
        ['GET', item],
        ['PATCH', item],
        ['GET', item],
      ]);
    },
    async observe(id) {
      const search = await ok(url + docs + '/search?q=*&query_by=title', 'GET', undefined, headers);
      const doc = search.hits.map((h) => h.document).find((r) => r.id === id);
      return { found: Boolean(doc), count: search.found, key: doc?.title, value: doc?.copies };
    },
    shouldFault(trace) {
      return trace.method === 'PATCH' && trace.sent?.copies === 7 && trace.status === 200;
    },
    async fault(id) {
      await ok(url + docs + '/' + id, 'PATCH', { copies: 6 }, headers);
    },
    close: stop,
  };
}
async function startMountebank(dir) {
  const url = origin(await port());
  const stop = await launch(
    process.execPath,
    [
      path.join(tools, 'node_modules/mountebank/bin/mb'),
      'start',
      '--host',
      host,
      '--port',
      new URL(url).port,
      '--localOnly',
      '--nologfile',
      '--loglevel',
      'error',
      '--pidfile',
      path.join(dir, 'mb.pid'),
    ],
    url + '/imposters',
    dir,
  );
  return {
    url,
    headers: {},
    mutation: 'PUT',
    field: 'stubs[0].responses[0].is.body',
    initial: 'draft',
    goal: stage,
    damaged: 'draft',
    async reset() {
      await ok(url + '/imposters', 'DELETE');
    },
    async demo(send) {
      const created = await send('POST', '/imposters', { protocol: 'http', name: title, stubs: [stub('draft')] });
      const item = '/imposters/' + created.port;
      await send('GET', item);
      await send('PUT', item + '/stubs/0', stub(stage));
      await send('GET', item);
    },
    subject(log) {
      return log.find((r) => r.method === 'POST' && r.path === '/imposters' && r.status === 201)?.result?.port;
    },
    expected(id, log) {
      const item = '/imposters/' + id;
      return stages(log, [
        ['POST', '/imposters'],
        ['GET', item],
        ['PUT', item + '/stubs/0'],
        ['GET', item],
      ]);
    },
    async observe(id) {
      const all = await ok(url + '/imposters');
      const found = all.imposters.find((r) => r.port === id);
      const body = found ? await request(origin(id) + '/test') : null;
      return { found: Boolean(found), count: all.imposters.length, key: found?.name, value: body?.value };
    },
    async readyForFault(id) {
      // A data-plane request increments numberOfRequests. This admin read
      // confirms the successful write without changing the compared state.
      const record = await ok(url + '/imposters/' + id);
      return record.port === id && record.name === title && record.stubs[0].responses[0].is.body === stage;
    },
    shouldFault(trace) {
      return trace.method === 'PUT' && trace.sent?.responses?.[0]?.is?.body === stage && trace.status === 200;
    },
    async fault(id) {
      await ok(url + '/imposters/' + id + '/stubs/0', 'PUT', stub('draft'));
    },
    close: stop,
  };
}

export const applications = ['pouch', 'typesense', 'mountebank'];
function stages(log, expected) {
  let at = 0;
  for (const row of log) {
    const next = expected[at];
    if (next && row.method === next[0] && row.path === next[1] && row.status >= 200 && row.status < 300) at++;
  }
  return at;
}
export async function start(name) {
  const dir = await mkdtemp(path.join(tmpdir(), 'parity-native-'));
  let native;
  try {
    native = await {
      pouch: startPouch,
      typesense: startTypesense,
      graph: (dir) => startTypesense(dir, true),
      mountebank: startMountebank,
    }[name](dir);
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  const log = [];
  let applied = 0,
    armed = false,
    initialObserved = false,
    fixtureFailure;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = chunks.length ? Buffer.concat(chunks).toString() : null;
      const upstream = await fetch(native.url + req.url, {
        method: req.method,
        headers: {
          ...Object.fromEntries(
            Object.entries(req.headers).filter(([k]) =>
              ['authorization', 'x-typesense-api-key', 'accept', 'content-type'].includes(k),
            ),
          ),
          'accept-encoding': 'identity',
        },
        body: payload,
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      const bytes = await upstream.text();
      let result;
      try {
        result = JSON.parse(bytes);
      } catch {}
      const trace = {
        method: req.method,
        path: req.url,
        status: upstream.status,
        sent: payload ? JSON.parse(payload) : null,
        result,
      };
      log.push(trace);
      const id = native.subject(log);
      if (
        id !== undefined &&
        req.method === 'GET' &&
        !initialObserved &&
        native.expected(id, log) === (native.initialStage ?? 2)
      ) {
        const witness = await native.observe(id);
        initialObserved =
          witness.found && witness.count === 1 && witness.value === native.initial && witness.graphCorrect !== false;
      }
      if (armed && id !== undefined && native.shouldFault(trace) && applied === 0) {
        const ready = native.readyForFault
          ? await native.readyForFault(id)
          : await native
              .observe(id)
              .then(
                (witness) =>
                  witness.count === 1 &&
                  witness.found &&
                  witness.value === native.goal &&
                  witness.graphCorrect !== false,
              );
        if (ready) {
          await native.fault(id, armed);
          applied++;
        }
      }
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
      });
      res.end(bytes);
    } catch (error) {
      fixtureFailure = String(error);
      res.writeHead(502);
      res.end(JSON.stringify({ fixtureFailure: String(error) }));
    }
  });
  const url = await listen(server);
  return {
    url,
    headers: native.headers,
    log,
    field: native.field,
    faults: native.faults ?? [native.field],
    stageCount: native.stageCount ?? 4,
    schema: native.schema,
    demo: native.demo,
    async reset(role, fault = false) {
      log.length = 0;
      applied = 0;
      armed = fault;
      initialObserved = false;
      await native.reset(role);
    },
    async oracle() {
      assert.equal(fixtureFailure, undefined, 'native fixture failed: ' + fixtureFailure);
      const id = native.subject(log);
      const witnessed = await native.observe(id);
      const successfulStages = id === undefined && !native.bindingErrors ? 0 : native.expected(id, log);
      const bindingErrors = native.bindingErrors
        ? native.bindingErrors(log)
        : log.filter(
            (r) => r.method === native.mutation && (id === undefined || !r.path.split('/').includes(String(id))),
          ).length;
      const suppliedKey = name === 'pouch' ? '_id' : name === 'mountebank' ? 'port' : 'id';
      const allocation = log
        .filter((r) => r.method === 'POST' && r.status === 201)
        .map((r) => {
          const acknowledgedKey = r.result[name === 'mountebank' ? 'port' : 'id'];
          const chosen = r.sent[suppliedKey];
          const origin =
            chosen === undefined || (name === 'mountebank' && chosen === 0)
              ? 'native'
              : String(chosen) === String(acknowledgedKey)
                ? 'client'
                : 'unverified';
          return { path: r.path, origin, requested: chosen, acknowledged: acknowledgedKey };
        });
      return {
        id,
        allocation,
        recordedAllocation:
          allocation.length === (name === 'graph' ? 4 : 1) && allocation.every((a) => a.origin === 'native'),
        successfulStages,
        bindingErrors,
        initialObserved,
        applied,
        ...witnessed,
        workflow:
          successfulStages === (native.stageCount ?? 4) &&
          bindingErrors === 0 &&
          initialObserved &&
          witnessed.count === 1 &&
          witnessed.key === title &&
          witnessed.value === native.goal &&
          witnessed.graphCorrect !== false,
        damaged:
          successfulStages === (native.stageCount ?? 4) &&
          bindingErrors === 0 &&
          initialObserved &&
          applied === 1 &&
          witnessed.key === title &&
          (native.isDamaged ? native.isDamaged(witnessed, armed) : witnessed.value === native.damaged),
      };
    },
    async close() {
      await closeServer(server);
      await native.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function record(name) {
  const app = await start(name);
  try {
    await app.reset('demonstration');
    const entries = [];
    await app.demo(async (method, path, body) => {
      const response = await request(app.url + path, method, body, app.headers);
      assert(
        response.status >= 200 && response.status < 300,
        name + ' ' + method + ' ' + path + ' ' + response.status + ' ' + response.text.slice(0, 300),
      );
      entries.push({
        startedDateTime: new Date().toISOString(),
        time: 0,
        request: {
          method,
          url: 'http://demonstration.invalid' + path,
          httpVersion: 'HTTP/1.1',
          headers: [],
          queryString: [],
          ...(body === undefined ? {} : { postData: { mimeType: 'application/json', text: JSON.stringify(body) } }),
        },
        response: {
          status: response.status,
          statusText: '',
          httpVersion: 'HTTP/1.1',
          headers: [],
          content: { mimeType: response.type, size: Buffer.byteLength(response.text), text: response.text },
        },
        cache: {},
        timings: { send: 0, wait: 0, receive: 0 },
      });
      return response.value;
    });
    const oracle = await app.oracle();
    assert(oracle.workflow, name + ' demonstration not proven ' + JSON.stringify(oracle));
    return {
      schema: app.schema?.(),
      har: { log: { version: '1.2', creator: { name: 'Parity development study', version: '1' }, entries } },
      oracle,
    };
  } finally {
    await app.close();
  }
}
