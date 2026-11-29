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
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';
import { proxy } from '../../../scripts/eval/harness.mjs';
import { ATTEMPTS, again, fetchRetry, must, request, retryAfter } from '../../../scripts/eval/rig.mjs';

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
