// The rig's own requests are retried; what Parity is sent is not touched.
//
//   node --test tests/acceptance/rig/
//
// Round 1 lost an application to a 429 answered to a request of the rig (ROUND2_PLAN.md, M10).
// Two things are held here, against small servers started by the test itself:
//
//   - a request the rig makes (scripts/eval/rig.mjs) survives 429, 502, 503, 504 and a refused
//     connection, within a bound, and a whole step of the rig that reads can be run again;
//   - the proxy Parity talks through (scripts/eval/harness.mjs) passes a 429 or an error on
//     exactly as the application gave it, once, with nothing retried and nothing injected:
//     how the engine handles it is what the evaluation measures.
//
// Nothing here runs Parity or starts an application.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { notStarted, parity, proxy, relayRecord, started } from '../../../scripts/eval/harness.mjs';
import { ATTEMPTS, again, fetchRetry, must, request, requestRetries, retryAfter, untilUp } from '../../../scripts/eval/rig.mjs';

/** A server that answers with `answer(req, n, res)`, counting the requests it received. */
async function server(answer) {
  const seen = [];
  const s = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      answer(req, seen.length, res);
    });
  });
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${s.address().port}`, port: s.address().port, seen, close: () => new Promise((resolve) => { s.closeAllConnections(); s.close(resolve); }) };
}
const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
/** A port nothing listens on. */
async function closedPort() {
  const s = net.createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

test('Retry-After is read as seconds or as a date, and bounded', () => {
  assert.equal(retryAfter('2'), 2000);
  assert.equal(retryAfter('0'), 0);
  assert.equal(retryAfter('3600'), 60_000);
  assert.equal(retryAfter(new Date(10_000).toUTCString(), 4000), 6000);
  assert.equal(retryAfter(''), null);
  assert.equal(retryAfter(null), null);
  assert.equal(retryAfter('soon'), null);
});

test('a 429 answered to the rig is waited out, not fatal', async () => {
  const app = await server((req, n, res) => (n <= 3 ? json(res, 429, { message: 'Too many requests, please try again later.' }, { 'retry-after': '0' }) : json(res, 200, { ok: true })));
  try {
    assert.deepEqual(await must(`${app.url}/api/projects`), { ok: true });
    assert.equal(app.seen.length, 4);
    // A write that was refused with 429 was not carried out, so it is sent again too.
    assert.deepEqual(await must(`${app.url}/api/projects`, { body: { name: 'x' } }), { ok: true });
  } finally {
    await app.close();
  }
});

test('502, 503 and 504 are retried; any other answer is returned as it is', async () => {
  for (const status of [502, 503, 504]) {
    const app = await server((req, n, res) => (n === 1 ? json(res, status, {}) : json(res, 200, { n })));
    try {
      const res = await fetchRetry(`${app.url}/x`, { firstPause: 1 });
      assert.equal(res.status, 200);
      assert.equal(app.seen.length, 2, `${status}`);
    } finally {
      await app.close();
    }
  }
  for (const status of [400, 401, 403, 404, 409, 500]) {
    const app = await server((req, n, res) => json(res, status, { status }));
    try {
      assert.equal((await request(`${app.url}/x`)).status, status);
      assert.equal(app.seen.length, 1, `${status} is an answer, not a reason to ask again`);
    } finally {
      await app.close();
    }
  }
});

test('a write answered 502 or 504 is NOT sent again: the application may have carried it out; refused with 429 or 503, it is', async () => {
  // A 502 or a 504 comes from a front of the application that lost the answer or gave up
  // waiting for it; the application behind it may have created the thing. Sent again, one
  // copy would hold it twice and the two copies would differ before the engine ever ran.
  for (const method of ['POST', 'PATCH']) for (const status of [502, 504]) {
    const app = await server((req, n, res) => (n === 1 ? json(res, status, {}) : json(res, 200, { n })));
    try {
      const res = await fetchRetry(`${app.url}/api/things`, { method, body: '{"name":"x"}', firstPause: 1 });
      assert.equal(res.status, status, `${method} ${status}: the answer is returned as it is`);
      assert.equal(app.seen.length, 1, `${method} ${status}: received once`);
    } finally {
      await app.close();
    }
  }
  // A request that had to succeed then fails with that answer, so that the step it belongs to starts over.
  const failing = await server((req, n, res) => json(res, 504, { error: 'gateway timeout' }));
  try {
    await assert.rejects(must(`${failing.url}/api/things`, { body: { name: 'x' } }), /POST .*\/api\/things answered 504/);
    assert.equal(failing.seen.length, 1);
  } finally {
    await failing.close();
  }
  // Refused: the application says it did not take the request, so it is sent again whatever its method.
  for (const method of ['POST', 'PATCH']) for (const status of [429, 503]) {
    const app = await server((req, n, res) => (n === 1 ? json(res, status, {}, { 'retry-after': '0' }) : json(res, 200, { n })));
    try {
      assert.equal((await fetchRetry(`${app.url}/api/things`, { method, body: '{"name":"x"}', firstPause: 1 })).status, 200);
      assert.equal(app.seen.length, 2, `${method} ${status}`);
    } finally {
      await app.close();
    }
  }
  // What can be sent twice without doing something twice is sent again after 502 and 504 as before.
  for (const method of ['GET', 'PUT', 'DELETE']) for (const status of [502, 504]) {
    const app = await server((req, n, res) => (n === 1 ? json(res, status, {}) : json(res, 200, { n })));
    try {
      assert.equal((await fetchRetry(`${app.url}/api/things/4`, { method, ...(method === 'PUT' ? { body: '{}' } : {}), firstPause: 1 })).status, 200);
      assert.equal(app.seen.length, 2, `${method} ${status}`);
    } finally {
      await app.close();
    }
  }
  requestRetries();
});

test('every request of the rig that is sent again is on the record: what, after which answer, how often; and its query is not', async () => {
  requestRetries();
  const app = await server((req, n, res) => (req.url.startsWith('/limited') && n <= 2 ? json(res, 429, {}, { 'retry-after': '0' }) : req.url === '/seed' && n === 4 ? json(res, 503, {}) : json(res, 200, { n })));
  try {
    assert.equal((await fetchRetry(`${app.url}/limited?token=not-for-the-record`, { firstPause: 1 })).status, 200);
    assert.equal(app.seen.length, 3);
    assert.equal((await fetchRetry(`${app.url}/seed`, { method: 'POST', body: '{}', firstPause: 1 })).status, 200);
    assert.equal((await fetchRetry(`${app.url}/plain`, { firstPause: 1 })).status, 200);
  } finally {
    await app.close();
  }
  const dead = await closedPort();
  await assert.rejects(fetchRetry(`http://127.0.0.1:${dead}/gone`, { attempts: 3, firstPause: 1 }), /fetch failed/);
  assert.deepEqual(requestRetries(), [
    { request: 'GET /gone', after: 'ECONNREFUSED', times: 2 },
    { request: 'GET /limited', after: '429', times: 2 },
    { request: 'POST /seed', after: '503', times: 1 },
  ]);
  // Read once: the record starts again from nothing.
  assert.deepEqual(requestRetries(), []);
});

test('the retries are bounded: the last answer is returned and a required request then fails with it', async () => {
  const app = await server((req, n, res) => json(res, 429, { message: 'slow down' }));
  try {
    const res = await fetchRetry(`${app.url}/x`, { firstPause: 1 });
    assert.equal(res.status, 429);
    assert.equal(app.seen.length, ATTEMPTS);
    assert.equal(ATTEMPTS, 8);
    await assert.rejects(must(`${app.url}/y`, { headers: {}, attempts: 2 }), /answered 429/);
  } finally {
    await app.close();
  }
});

test('a refused connection is retried, for a write as well: nothing can have been received', async () => {
  const port = await closedPort();
  const late = http.createServer((req, res) => { req.resume(); req.on('end', () => json(res, 200, { up: true })); });
  const timer = setTimeout(() => late.listen(port, '127.0.0.1'), 60);
  try {
    const res = await fetchRetry(`http://127.0.0.1:${port}/seed`, { method: 'POST', body: '{}', firstPause: 20 });
    assert.equal(res.status, 200);
  } finally {
    clearTimeout(timer);
    late.closeAllConnections();
    await new Promise((resolve) => late.close(resolve));
  }
  const dead = await closedPort();
  await assert.rejects(fetchRetry(`http://127.0.0.1:${dead}/x`, { attempts: 3, firstPause: 1 }), /fetch failed/);
});

test('a write whose connection broke after it was received is NOT sent again; a read is', async () => {
  // The application takes the request and drops the connection without answering. A second
  // POST could create the resource twice on one copy and make the two copies differ.
  const dropping = await server((req, n, res) => (n === 1 ? res.socket.destroy() : json(res, 200, { n })));
  try {
    await assert.rejects(fetchRetry(`${dropping.url}/api/things`, { method: 'POST', body: '{"name":"x"}', firstPause: 1 }), /fetch failed/);
    assert.equal(dropping.seen.length, 1, 'the POST reached the application once and was not repeated');
    const res = await fetchRetry(`${dropping.url}/api/things`, { firstPause: 1 });
    assert.equal(res.status, 200);
  } finally {
    await dropping.close();
  }
  const reading = await server((req, n, res) => (n === 1 ? res.socket.destroy() : json(res, 200, { n })));
  try {
    assert.equal((await fetchRetry(`${reading.url}/api/things`, { firstPause: 1 })).status, 200);
    assert.equal(reading.seen.length, 2);
  } finally {
    await reading.close();
  }
});

test('a whole step of the rig is run again when it fails, a bounded number of times, and says so', async () => {
  const retried = [];
  let calls = 0;
  const value = await again('truth()', async () => {
    calls += 1;
    if (calls < 3) throw new Error(`GET /api/x answered 429 (call ${calls})`);
    return [['a', 'b']];
  }, { firstPause: 1, onRetry: (entry) => retried.push(entry) });
  assert.deepEqual(value, [['a', 'b']]);
  assert.equal(calls, 3);
  assert.deepEqual(retried.map((r) => [r.step, r.attempt]), [['truth()', 1], ['truth()', 2]]);
  assert.match(retried[0].error, /answered 429/);

  let failures = 0;
  const between = [];
  await assert.rejects(again('start()', async () => { failures += 1; throw new Error('gave up waiting'); }, { attempts: 2, firstPause: 1, before: () => between.push(failures) }), /gave up waiting/);
  assert.equal(failures, 2);
  assert.deepEqual(between, [1], 'what is left of the failed attempt is cleared away before the next');
});

test('an application that stops while it is being waited for is started again, a bounded number of times, and that is noted', async () => {
  // InfluxDB's image sets itself up before it serves: it starts the server, asks it once
  // whether it is up, and then asks whether it is set up already. On a busy machine the
  // second question arrives while the server is still preparing its store and is answered
  // 503; the image's script takes that for a failure, clears what it had written and exits
  // with status 1 (reproduced by giving the container a fifth of a processor). Started again,
  // it sets itself up. The rig used to wait three minutes on a port nobody listened on.
  const life = { state: 'stopped', starts: 0, probes: 0 };
  const notes = [];
  const value = await untilUp('influxdb token', async () => {
    life.probes += 1;
    if (life.state !== 'up') throw new Error('fetch failed');
    return 'ready';
  }, {
    stopped: () => (life.state === 'stopped' ? 'acc2-influxdb-a exited with status 1: Error: failed to check if already set up: 503 Service Unavailable' : null),
    restart: () => { life.starts += 1; life.state = life.starts < 2 ? 'stopped' : 'up'; },
    notes,
    pause: 1,
  });
  assert.equal(value, 'ready');
  assert.equal(life.starts, 2);
  assert.deepEqual(notes, [
    'influxdb token: acc2-influxdb-a exited with status 1: Error: failed to check if already set up: 503 Service Unavailable; started again (1)',
    'influxdb token: acc2-influxdb-a exited with status 1: Error: failed to check if already set up: 503 Service Unavailable; started again (2)',
  ]);
  // Something that stays up is waited for as before, and nothing is noted.
  const quiet = [];
  let calls = 0;
  assert.equal(await untilUp('x', async () => (calls += 1) >= 3, { stopped: () => null, restart: () => { throw new Error('not called'); }, notes: quiet, pause: 1 }), true);
  assert.deepEqual(quiet, []);
  // Something that stops every time is given up at once after the last restart, with the reason, not after minutes.
  let restarts = 0;
  const began = Date.now();
  await assert.rejects(untilUp('y', async () => false, { stopped: () => 'y-a exited with status 1: no luck', restart: () => { restarts += 1; }, restarts: 3, pause: 1 }), /^Error: y: stopped 4 times and was started again 3 times: y-a exited with status 1: no luck$/);
  assert.equal(restarts, 3);
  assert.ok(Date.now() - began < 2000);
  // Something that never comes up without stopping is given up like `until` gives up.
  await assert.rejects(untilUp('z', async () => { throw new Error('refused'); }, { stopped: () => null, restart: () => {}, tries: 3, pause: 1 }), /^Error: z: gave up waiting \(refused\)$/);
});

test('the proxy hands Parity a 429 exactly as the application gave it: once, unretried, unaltered', async () => {
  const body = { message: 'Too many requests, please try again later.' };
  const app = await server((req, n, res) => json(res, 429, body, { 'retry-after': '7', 'x-ratelimit-remaining': '0' }));
  const state = { seen: new Map(), fault: { route: 'GET /api/features', kind: 'drop_field', leaf: 0 }, applied: 0 };
  const through = await proxy(app.url, state);
  try {
    const res = await fetch(`${through.url}/api/features?limit=5`);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '7');
    assert.equal(res.headers.get('x-ratelimit-remaining'), '0');
    assert.deepEqual(await res.json(), body);
    assert.equal(app.seen.length, 1, 'the proxy asked the application once');
    assert.equal(app.seen[0].url, '/api/features?limit=5');
    // A refusal is not an answer the rig learns routes from or injects a fault into.
    assert.equal(state.applied, 0);
    assert.equal(state.seen.size, 0);
  } finally {
    through.close();
    await app.close();
  }
});

test('the proxy hands Parity a 503 and a 500 as they are, and a dead application as 502', async () => {
  for (const status of [500, 503]) {
    const app = await server((req, n, res) => json(res, status, { error: 'unavailable' }));
    const through = await proxy(app.url, { seen: new Map() });
    try {
      const res = await fetch(`${through.url}/api/x`, { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } });
      assert.equal(res.status, status);
      assert.deepEqual(await res.json(), { error: 'unavailable' });
      assert.equal(app.seen.length, 1);
      assert.equal(app.seen[0].body, '{"a":1}');
    } finally {
      through.close();
      await app.close();
    }
  }
  const through = await proxy(`http://127.0.0.1:${await closedPort()}`, { seen: new Map() });
  try {
    assert.equal((await fetch(`${through.url}/api/x`)).status, 502);
  } finally {
    through.close();
  }
});

test('the proxy still injects a fault into a successful answer on the faulted route, and only there', async () => {
  const app = await server((req, n, res) => json(res, 200, { id: 4, name: 'north' }));
  const state = { seen: new Map(), fault: { route: 'GET /api/rooms/4', kind: 'drop_field', leaf: 1 }, applied: 0 };
  const through = await proxy(app.url, state);
  try {
    assert.deepEqual(await (await fetch(`${through.url}/api/rooms/4`)).json(), { id: 4 });
    assert.equal(state.applied, 1);
    assert.equal(state.appliedPath, '$.name');
    assert.deepEqual(await (await fetch(`${through.url}/api/rooms/5`)).json(), { id: 4, name: 'north' });
    assert.equal(state.applied, 1);
    assert.deepEqual([...state.seen.keys()].sort(), ['GET /api/rooms/4', 'GET /api/rooms/5']);
  } finally {
    through.close();
    await app.close();
  }
});

// ───────────────────────────── connections the application had kept and closed ─────────────────────────────

/**
 * A server in the manner of uWSGI's own HTTP front (Linkding runs behind one): it answers a
 * request as if the connection would be kept, and closes it a moment later. A second request
 * sent on that connection is never read. `processed` counts the requests it acted on.
 */
async function closingServer({ dropFirst = false } = {}) {
  const state = { processed: [], connections: 0 };
  const s = net.createServer((socket) => {
    state.connections += 1;
    const first = state.connections === 1;
    let text = '';
    let answered = false;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      if (answered) return;
      text += chunk.toString('latin1');
      const end = text.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = Number(/content-length: (\d+)/i.exec(text)?.[1] ?? 0);
      if (text.length < end + 4 + length) return;
      answered = true;
      state.processed.push(text.split('\r\n')[0]);
      if (dropFirst && first) return socket.destroy();
      const body = JSON.stringify({ n: state.processed.length, name: 'north' });
      socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      setTimeout(() => socket.destroy(), 2);
    });
  });
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${s.address().port}`, state, close: () => new Promise((resolve) => s.close(resolve)) };
}

test('a connection the application had kept and then closed is the rig\'s to replace: Parity is not handed a 502 for it', async () => {
  // Found on Linkding while its target was verified: 1 or 2 of 300 requests sent over reused
  // connections got no answer. Between Parity and the application stands the rig's proxy, and
  // the reused connection is the proxy's own; without this, Parity would be handed a 502 that
  // the application never gave, on one side only and not the same one from run to run.
  const app = await closingServer();
  const through = await proxy(app.url, { seen: new Map() });
  try {
    const statuses = {};
    for (let i = 0; i < 200; i++) {
      const res = await fetch(`${through.url}/api/bookmarks/${i}`);
      statuses[res.status] = (statuses[res.status] ?? 0) + 1;
      if (res.status === 200) assert.equal((await res.json()).name, 'north');
      else await res.arrayBuffer();
    }
    assert.deepEqual(statuses, { 200: 200 });
    // Each request was acted on once: the ones sent again had never been read.
    assert.equal(app.state.processed.length, 200);
    assert.deepEqual(app.state.processed.slice(0, 2), ['GET /api/bookmarks/0 HTTP/1.1', 'GET /api/bookmarks/1 HTTP/1.1']);
    // The test did meet the situation: connections were reused, or there would be 200 of them.
    assert.ok(app.state.connections >= 1);
  } finally {
    through.close();
    await app.close();
  }
});

test('an application that takes a request and drops the connection is still passed on as it was: 502, once, not sent again', async () => {
  for (const method of ['GET', 'POST']) {
    const app = await closingServer({ dropFirst: true });
    const through = await proxy(app.url, { seen: new Map() });
    try {
      const res = await fetch(`${through.url}/api/things`, { method, ...(method === 'POST' ? { body: '{"a":1}', headers: { 'content-type': 'application/json' } } : {}) });
      assert.equal(res.status, 502, method);
      assert.equal(app.state.processed.length, 1, `${method}: the application received it once`);
    } finally {
      through.close();
      await app.close();
    }
  }
});

test('a write is never sent a second time by the proxy, whatever happens to its connection', async () => {
  const app = await closingServer();
  const through = await proxy(app.url, { seen: new Map() });
  try {
    let answered = 0;
    for (let i = 0; i < 60; i++) {
      const res = await fetch(`${through.url}/api/things`, { method: 'POST', body: `{"i":${i}}`, headers: { 'content-type': 'application/json' } });
      await res.arrayBuffer();
      if (res.status === 200) answered += 1;
      else assert.equal(res.status, 502);
    }
    // Every POST the application acted on was answered, and none was acted on twice.
    assert.equal(app.state.processed.length, answered);
  } finally {
    through.close();
    await app.close();
  }
});

// ───────────────────────────── what the proxy did with Parity's requests is on the record ─────────────────────────────

/**
 * An application that keeps connections properly, and does with the SECOND request of a
 * connection what `second(socket, line, state, answer)` says. `received` lists every request
 * it read; a DELETE it acted on is remembered, and a second one is answered 404.
 */
async function keepingServer(second) {
  const state = { received: [], connections: 0, deleted: false };
  const sockets = new Set();
  const s = net.createServer((socket) => {
    state.connections += 1;
    sockets.add(socket);
    let onThis = 0;
    let text = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1');
      for (;;) {
        const end = text.indexOf('\r\n\r\n');
        if (end < 0) return;
        const length = Number(/content-length: (\d+)/i.exec(text.slice(0, end))?.[1] ?? 0);
        if (text.length < end + 4 + length) return;
        const line = text.split('\r\n')[0];
        text = text.slice(end + 4 + length);
        onThis += 1;
        state.received.push(line.replace(' HTTP/1.1', ''));
        const answer = () => {
          let status = '200 OK';
          let body = JSON.stringify({ id: 4, name: 'north', n: state.received.length });
          if (line.startsWith('DELETE')) {
            if (state.deleted) { status = '404 Not Found'; body = JSON.stringify({ error: 'no such thing' }); } else { state.deleted = true; body = JSON.stringify({ deleted: true }); }
          }
          socket.write(`HTTP/1.1 ${status}\r\ncontent-type: application/json\r\nconnection: keep-alive\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        };
        if (onThis === 2 && second) { second(socket, line, state, answer); return; }
        answer();
      }
    });
  });
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${s.address().port}`, state, close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); s.close(resolve); }) };
}
/** A request through the proxy; what came back, or that nothing did within `ms`. */
const ask = (url, init = {}, ms = 3000) => Promise.race([
  fetch(url, init).then(async (res) => ({ status: res.status, body: await res.text() })).catch((error) => ({ failed: String(error?.cause?.code ?? error?.cause?.message ?? error.message) })),
  new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), ms)),
]);
const QUIET = { times: 0, by_route: [] };

test('requests that are passed on and answered leave nothing on the record but their number', async () => {
  const app = await server((req, n, res) => (n === 2 ? json(res, 429, { message: 'slow down' }) : n === 3 ? json(res, 500, { error: 'x' }) : json(res, 200, { n })));
  const state = { seen: new Map() };
  const through = await proxy(app.url, state);
  try {
    for (let i = 0; i < 5; i++) await (await fetch(`${through.url}/api/things/${i}`)).arrayBuffer();
    // A 429 and a 500 are answers of the application: passed on, and not the proxy's doing.
    assert.deepEqual(relayRecord(state), { connections: 'kept', requests: 5, sent_again: QUIET, not_answered_by_the_application: QUIET });
    assert.equal(app.seen.length, 5);
  } finally {
    through.close();
    await app.close();
  }
});

test('a read sent again after a kept connection failed is on the record: the route, how often, why, and what was answered then', async () => {
  // The application read the request and dropped the connection. The proxy cannot tell that
  // from a connection the application had closed before the request arrived, so a read (which
  // changes nothing in the application) is sent once more; and because it cannot tell, every
  // such request is recorded, so that the results show whether and how often it happened.
  const app = await keepingServer((socket) => socket.destroy());
  const state = { seen: new Map() };
  const through = await proxy(app.url, state);
  try {
    assert.equal((await ask(`${through.url}/api/things/4`)).status, 200);
    const second = await ask(`${through.url}/api/things/4?expand=1`);
    assert.equal(second.status, 200);
    assert.deepEqual(app.state.received, ['GET /api/things/4', 'GET /api/things/4?expand=1', 'GET /api/things/4?expand=1']);
    const record = relayRecord(state);
    assert.equal(record.requests, 2);
    assert.deepEqual(record.sent_again, { times: 1, by_route: [{ route: 'GET /api/things/4', times: 1, because: { 'socket hang up': 1 }, then_answered: { 200: 1 } }] });
    assert.deepEqual(record.not_answered_by_the_application, QUIET);
  } finally {
    through.close();
    await app.close();
  }
});

test('a request that changes something is never sent twice: a DELETE, PUT, POST or PATCH the application acted on and dropped is 502, as in round 1', async () => {
  // POST and PATCH are the ones that matter most: a POST sent twice creates a resource twice
  // on one side. Each is sent on a kept connection, the one case in which the proxy sends
  // anything again, and the application counts what it received.
  for (const method of ['DELETE', 'PUT', 'POST', 'PATCH']) {
    const app = await keepingServer((socket, line, state) => { if (line.startsWith('DELETE')) state.deleted = true; socket.destroy(); });
    const state = { seen: new Map() };
    const through = await proxy(app.url, state);
    try {
      assert.equal((await ask(`${through.url}/api/things/4`)).status, 200);
      const second = await ask(`${through.url}/api/things/4`, { method, ...(method === 'DELETE' ? {} : { body: '{"name":"south"}', headers: { 'content-type': 'application/json' } }) });
      // Not the 404 a second DELETE would get, and not a 200 the application never gave.
      assert.deepEqual(second, { status: 502, body: '' }, method);
      assert.deepEqual(app.state.received, ['GET /api/things/4', `${method} /api/things/4`], `${method}: received once`);
      const record = relayRecord(state);
      assert.deepEqual(record.sent_again, QUIET);
      assert.deepEqual(record.not_answered_by_the_application, { times: 1, by_route: [{ route: `${method} /api/things/4`, times: 1, because: { 'no answer on a connection the proxy was reusing (socket hang up)': 1 }, passed_on_as: { 502: 1 } }] });
    } finally {
      through.close();
      await app.close();
    }
  }
});

test('an answer that ends before it is complete is passed on as 502 at once, is recorded, and the request is not sent again', async () => {
  const partial = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 200\r\n\r\n{"id":4,"na';
  for (const [how, end] of [['closed', (socket) => socket.destroy()], ['reset', (socket) => socket.resetAndDestroy()]]) {
    const app = await keepingServer((socket) => { socket.write(partial); setTimeout(() => end(socket), 5); });
    const state = { seen: new Map() };
    const through = await proxy(app.url, state);
    try {
      assert.equal((await ask(`${through.url}/api/things/4`)).status, 200);
      const began = Date.now();
      const second = await ask(`${through.url}/api/things/4`);
      // Round 1's proxy answered 502 when the connection was reset in the middle of an answer
      // and never answered at all when it was closed. Both are now what the first was.
      assert.deepEqual(second, { status: 502, body: '' }, how);
      assert.ok(Date.now() - began < 2000, `${how}: answered at once`);
      // The application had begun to answer: the request is not sent a second time.
      assert.deepEqual(app.state.received, ['GET /api/things/4', 'GET /api/things/4'], how);
      const record = relayRecord(state);
      assert.deepEqual(record.sent_again, QUIET, how);
      assert.deepEqual(record.not_answered_by_the_application, { times: 1, by_route: [{ route: 'GET /api/things/4', times: 1, because: { 'the answer ended before it was complete': 1 }, passed_on_as: { 502: 1 } }] }, how);
    } finally {
      through.close();
      await app.close();
    }
  }
});

test('an answer the proxy passes straight through and that ends early cuts Parity\'s connection as the application\'s was cut', async () => {
  // Bytes that are not text are not held: the head of the answer has gone to Parity already.
  const app = await keepingServer((socket) => { socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncontent-length: 5000\r\n\r\n0123456789'); setTimeout(() => socket.destroy(), 5); });
  const state = { seen: new Map() };
  const through = await proxy(app.url, state);
  try {
    assert.equal((await ask(`${through.url}/files/1`)).status, 200);
    const second = await ask(`${through.url}/files/1`);
    assert.ok(second.failed, `the connection was cut: ${JSON.stringify(second)}`);
    assert.deepEqual(relayRecord(state).not_answered_by_the_application, { times: 1, by_route: [{ route: 'GET /files/1', times: 1, because: { 'the answer ended before it was complete': 1 }, passed_on_as: { 'a cut connection': 1 } }] });
  } finally {
    through.close();
    await app.close();
  }
});

test('an answer of text too large to hold is 502 as before, and recorded', async () => {
  const big = Buffer.alloc(9 * 1024 * 1024, 0x61);
  const app = await server((req, n, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(big); });
  const state = { seen: new Map() };
  const through = await proxy(app.url, state);
  try {
    assert.equal((await ask(`${through.url}/dump`)).status, 502);
    assert.deepEqual(relayRecord(state).not_answered_by_the_application.by_route, [{ route: 'GET /dump', times: 1, because: { 'an answer of text larger than the 8 MB the proxy holds': 1 }, passed_on_as: { 502: 1 } }]);
  } finally {
    through.close();
    await app.close();
  }
});

test('a dead application and a dropped first request are recorded as what they are: no answer, on a new connection', async () => {
  const state = { seen: new Map() };
  const through = await proxy(`http://127.0.0.1:${await closedPort()}`, state);
  try {
    assert.equal((await ask(`${through.url}/api/x`)).status, 502);
    assert.deepEqual(relayRecord(state).not_answered_by_the_application, { times: 1, by_route: [{ route: 'GET /api/x', times: 1, because: { 'no answer on a new connection (connect ECONNREFUSED)': 1 }, passed_on_as: { 502: 1 } }] });
  } finally {
    through.close();
  }
  const app = await closingServer({ dropFirst: true });
  const dropped = { seen: new Map() };
  const second = await proxy(app.url, dropped);
  try {
    assert.equal((await ask(`${second.url}/api/things`)).status, 502);
    assert.deepEqual(relayRecord(dropped).sent_again, QUIET);
    assert.deepEqual(relayRecord(dropped).not_answered_by_the_application.by_route.map((entry) => [entry.route, entry.because]), [['GET /api/things', { 'no answer on a new connection (socket hang up)': 1 }]]);
  } finally {
    second.close();
    await app.close();
  }
});

test('the record of an application that closes its kept connections: every request sent again was a read, and was answered', async () => {
  const app = await closingServer();
  const state = { seen: new Map() };
  const through = await proxy(app.url, state);
  try {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
    const one = (i) => new Promise((resolve) => {
      http.get(`${through.url}/api/bookmarks/${i % 5}`, { agent }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', () => resolve('failed'));
    });
    const statuses = await Promise.all(Array.from({ length: 240 }, (_, i) => one(i)));
    agent.destroy();
    assert.deepEqual([...new Set(statuses)], [200]);
    assert.equal(app.state.processed.length, 240, 'each request was acted on once');
    const record = relayRecord(state);
    assert.equal(record.requests, 240);
    assert.deepEqual(record.not_answered_by_the_application, QUIET);
    // With eight in flight the proxy does meet connections the application has closed.
    assert.ok(record.sent_again.times > 0, 'the situation was met');
    assert.equal(record.sent_again.by_route.reduce((n, entry) => n + entry.times, 0), record.sent_again.times);
    for (const entry of record.sent_again.by_route) {
      assert.match(entry.route, /^GET \/api\/bookmarks\/[0-4]$/);
      assert.deepEqual(entry.then_answered, { 200: entry.times });
    }
  } finally {
    through.close();
    await app.close();
  }
});

// ───────────────────────────── an application that ends every connection itself: a connection for each request ─────────────────────────────

test('with a connection of its own for every request, nothing is ever sent twice to an application that closes its connections', async () => {
  const app = await closingServer();
  const state = { seen: new Map() };
  const through = await proxy(app.url, state, { connections: 'own' });
  try {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
    const one = (i) => new Promise((resolve) => {
      http.get(`${through.url}/api/bookmarks/${i}`, { agent }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', () => resolve('failed'));
    });
    const statuses = await Promise.all(Array.from({ length: 400 }, (_, i) => one(i)));
    agent.destroy();
    assert.deepEqual([...new Set(statuses)], [200]);
    assert.equal(app.state.processed.length, 400);
    assert.equal(app.state.connections, 400, 'a connection for each request');
    assert.deepEqual(relayRecord(state), { connections: 'own', requests: 400, sent_again: QUIET, not_answered_by_the_application: QUIET });
  } finally {
    through.close();
    await app.close();
  }
});

test('with a connection of its own, the application is told what it is told on a kept one, and a dropped request is 502, once', async () => {
  // The same request line and headers reach the application either way (`connection:
  // keep-alive` included), so it answers the same; only the connection differs.
  const told = {};
  for (const connections of ['kept', 'own']) {
    const app = await server((req, n, res) => json(res, 200, { n }));
    const through = await proxy(app.url, { seen: new Map() }, { connections });
    try {
      await (await fetch(`${through.url}/api/x?y=1`, { headers: { authorization: 'Token abc', accept: 'application/json' } })).arrayBuffer();
      told[connections] = app.seen[0].headers;
    } finally {
      through.close();
      await app.close();
    }
  }
  const { host: hostKept, ...kept } = told.kept;
  const { host: hostOwn, ...own } = told.own;
  assert.deepEqual(own, kept);
  assert.equal(kept.connection, 'keep-alive');
  for (const method of ['GET', 'DELETE']) {
    const app = await keepingServer();
    const dropping = await closingServer({ dropFirst: true });
    const state = { seen: new Map() };
    const through = await proxy(dropping.url, state, { connections: 'own' });
    try {
      assert.deepEqual(await ask(`${through.url}/api/things/4`, { method }), { status: 502, body: '' });
      assert.equal(dropping.state.processed.length, 1, `${method}: received once`);
      assert.deepEqual(relayRecord(state).sent_again, QUIET);
    } finally {
      through.close();
      await dropping.close();
      await app.close();
    }
  }
});

// ───────────────────────────── the engine cannot be started ─────────────────────────────

test('a process the machine cannot start is tried again, and then it is the rig\'s failure: said, not waited on for ever', async () => {
  // Starting the binary can fail before anything of it runs: a machine out of processes or of
  // files refuses for a moment (EAGAIN, EMFILE). Nothing of the engine ran, so it is tried
  // again; what stays refused is reported as the rig's own failure. As the harness was, the
  // refusal was an event nobody listened for: the program died of it in the middle of an
  // application, or waited for a process that did not exist.
  const refused = (code) => Object.assign(new Error(`spawn ${code}`), { code });
  let calls = 0;
  const value = await started(async () => {
    calls += 1;
    if (calls < 3) throw refused(calls === 1 ? 'EAGAIN' : 'EMFILE');
    return { code: 0, out: 'ok' };
  }, { pause: 1 });
  assert.deepEqual([value, calls], [{ code: 0, out: 'ok' }, 3]);
  // Refused every time: given up after a bounded number of tries, as the rig's failure.
  let tries = 0;
  await assert.rejects(started(async () => { tries += 1; throw refused('EAGAIN'); }, { pause: 1 }), (error) => {
    assert.equal(error.message, 'the engine could not be started (EAGAIN): the machine refused to start a process, 6 times');
    assert.equal(error.whose, 'rig');
    return true;
  });
  assert.equal(tries, 6);
  // Any other refusal will not pass by waiting: at once.
  let once = 0;
  await assert.rejects(started(async () => { once += 1; throw refused('ENOENT'); }, { pause: 1 }), /^Error: the engine could not be started \(ENOENT\)$/);
  assert.equal(once, 1);
  // And the real thing: a directory that does not exist cannot be the working directory of a process.
  await assert.rejects(parity(['--version'], '/nonexistent/acceptance-rig-test'), (error) => {
    assert.match(error.message, /^the engine could not be started \(ENOENT\)$/);
    assert.equal(error.whose, 'rig');
    return true;
  });
});

test('what `time` says when it could not start the binary is read as a start that failed, and nothing an engine does is', () => {
  const binary = '/work/target/release/parity';
  // macOS and the BSDs: the reason, then the resources of the process that never became the engine.
  const bsd = (reason) => `time: ${binary}: ${reason}\n        0.00 real         0.00 user         0.00 sys\n              999424  maximum resident set size\n`;
  assert.deepEqual([notStarted(binary, 127, bsd('No such file or directory')).code, notStarted(binary, 126, bsd('Permission denied')).code], ['ENOENT', 'EACCES']);
  assert.equal(notStarted(binary, 126, bsd('Resource temporarily unavailable')).code, 'EAGAIN');
  assert.equal(notStarted(binary, 126, bsd('Too many open files in system')).code, 'ENFILE');
  assert.equal(notStarted(binary, 126, bsd('Too many open files')).code, 'EMFILE');
  assert.equal(notStarted(binary, 126, bsd('Cannot allocate memory')).code, 'ENOMEM');
  assert.equal(notStarted(binary, 127, bsd('No such file or directory')).message, `time could not start ${binary}: No such file or directory`);
  // A reason this does not know is still a start that failed; it is not one that passes by waiting.
  assert.deepEqual([notStarted(binary, 126, bsd('Bad CPU type in executable')).code, notStarted(binary, 126, bsd('Bad CPU type in executable')).message], [undefined, `time could not start ${binary}: Bad CPU type in executable`]);
  // `time` could not even make a process: one line, and nothing else.
  assert.equal(notStarted(binary, 1, 'time: time: Resource temporarily unavailable\n').code, 'EAGAIN');
  // GNU time.
  assert.equal(notStarted(binary, 127, `/usr/bin/time: cannot run ${binary}: No such file or directory\nCommand exited with non-zero status 127\n`).code, 'ENOENT');
  assert.equal(notStarted(binary, 125, '/usr/bin/time: cannot fork: Resource temporarily unavailable\n').code, 'EAGAIN');
  // The engine ran: whatever it printed and whatever status it left with is its own.
  for (const [code, output] of [
    [0, ''],
    [1, 'Behaviour changed in 3 scenarios\n'],
    [1, 'time: time: Resource temporarily unavailable\nand the engine printed more\n'],
    [2, `error: ${binary}: No such file or directory\n`],
    [101, "thread 'main' panicked at src/main.rs\n"],
    [127, 'sh: curl: command not found\n'],
    [127, 'time: /another/binary: No such file or directory\n'],
    [126, `the report says: time: ${binary}: Permission denied\n`],
    [4, bsd('No such file or directory')],
  ]) assert.equal(notStarted(binary, code, output), null, `${code}: ${output.split('\n')[0]}`);
});

test('a binary that `time` cannot start is the rig\'s failure, not a run of the engine that wrote no report', async (t) => {
  // Where /usr/bin/time exists the rig starts `time`, and `time` starts the binary. The second
  // start failing used to come back as a finished run with status 127: an identical run then
  // failed with "no report" as the engine's own, the application could not be replaced
  // without a deviation, and a run with rejected credentials counted as not stopped.
  if (!existsSync('/usr/bin/time')) return t.skip('no /usr/bin/time on this machine: the rig starts the binary itself');
  const scratch = mkdtempSync(path.join(tmpdir(), 'rig-start-'));
  try {
    // NOT PARITY: files written by this test.
    const gone = path.join(scratch, 'no-such-engine');
    await assert.rejects(parity(['compare', '--quiet'], scratch, {}, gone), (error) => {
      assert.equal(error.message, 'the engine could not be started (ENOENT)');
      assert.equal(error.whose, 'rig');
      assert.equal(error.cause.message, `time could not start ${gone}: No such file or directory`);
      return true;
    });
    const locked = path.join(scratch, 'not-executable');
    writeFileSync(locked, '#!/bin/sh\necho never\n');
    chmodSync(locked, 0o644);
    await assert.rejects(parity(['compare'], scratch, {}, locked), (error) => {
      assert.equal(error.message, 'the engine could not be started (EACCES)');
      assert.equal(error.whose, 'rig');
      return true;
    });
    // A stand-in that does run and leaves with 127, having said something: a run, with its status.
    const ran = path.join(scratch, 'stand-in');
    writeFileSync(ran, '#!/bin/sh\necho "it ran: $1"\necho "time: something of its own" >&2\nexit 127\n');
    chmodSync(ran, 0o755);
    const out = await parity(['compare'], scratch, {}, ran);
    assert.equal(out.code, 127);
    assert.match(out.out, /it ran: compare/);
    assert.ok(out.ms >= 0 && out.peak_mb > 0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
