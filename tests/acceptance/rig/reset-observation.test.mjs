import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { calibrate, compareStateReadings } from '../../../scripts/eval/state.mjs';

test('a reset restores the state changed by a GET, and a failed readback cannot establish equivalence', async () => {
  const fixture = () => {
    let unread = true;
    let fail = false;
    const server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/reset') {
        unread = true;
        response.writeHead(204).end();
        return;
      }
      assert.equal(request.method, 'GET');
      assert.equal(request.url, '/message');
      if (fail) {
        response.writeHead(503).end();
      } else {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ unread }));
        unread = false;
      }
    });
    server.listen(0, '127.0.0.1');
    return { server, loseReadback: () => { fail = true; } };
  };
  const fixtures = { baseline: fixture(), candidate: fixture() };
  try {
    await Promise.all(Object.values(fixtures).map(({ server }) => once(server, 'listening')));
    const servers = Object.entries(fixtures).map(([side, { server }]) => [side, `http://127.0.0.1:${server.address().port}`]);
    const reset = () => Promise.all(servers.map(async ([, origin]) => {
      assert.equal((await fetch(`${origin}/reset`, { method: 'POST' })).status, 204);
    }));
    const read = async () => new Map(await Promise.all(servers.map(async ([side, origin]) => {
      const response = await fetch(`${origin}/message`);
      return [`${side} /message`, response.ok ? { status: response.status, body: await response.json() } : { failed: `answered ${response.status}` }];
    })));

    await reset();
    const initial = await read();
    const second = await read();
    const third = await read();
    const { varying, changed_by_reading } = calibrate(initial, second, third);
    assert.deepEqual([...changed_by_reading], [['baseline /message', ['$.unread']], ['candidate /message', ['$.unread']]]);
    assert.equal(compareStateReadings(initial, second, varying).equivalent, false);

    await reset();
    assert.equal(compareStateReadings(initial, await read(), varying).equivalent, true);

    await reset();
    fixtures.candidate.loseReadback();
    assert.deepEqual(compareStateReadings(initial, await read(), varying), {
      reads: 2, changed: [], unobserved: [{ read: 'candidate /message', before: null, after: 'answered 503' }], complete: false, equivalent: false,
    });
    assert.equal(compareStateReadings(new Map(), new Map()).equivalent, false);
  } finally {
    await Promise.all(Object.values(fixtures).map(({ server }) => new Promise((resolve) => server.close(resolve))));
  }
});
