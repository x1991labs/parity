import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';

const start = Date.UTC(2026, 5, 1, 12);
const ticks = [0, 1000, 10_000, 60_000, 600_000, 3_600_000];
const baseline = { clockOffset: 0, lifetime: 60_000 };
const synchronizedLifetime = { clockOffset: 1000, lifetime: 60_000 };
const extendedLifetime = { clockOffset: 0, lifetime: 61_000 };

async function trace(policy, includeReference) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const issuedAt = start + Number(url.searchParams.get('tick')) + policy.clockOffset;
    const body = { expiresAt: new Date(issuedAt + policy.lifetime).toISOString() };
    if (includeReference) body.issuedAt = new Date(issuedAt).toISOString();
    response.sendDate = false;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const exchanges = [];
    for (const tick of ticks) {
      const path = `/expiry?tick=${tick}`;
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
      exchanges.push({ path, status: response.status, body: await response.json() });
    }
    return exchanges;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('a clock offset and a lifetime regression have the same expiry trace', async () => {
  const control = await trace(baseline, false);
  const offset = await trace(synchronizedLifetime, false);
  const extended = await trace(extendedLifetime, false);
  assert.equal(control.length, ticks.length);
  assert.deepEqual(offset, extended);
  for (const [index, exchange] of control.entries()) {
    assert.equal(Date.parse(extended[index].body.expiresAt) - Date.parse(exchange.body.expiresAt), 1000);
  }
});

test('a reference from the same clock exposes the lifetime regression', async () => {
  const lifetime = (trace) => trace.map(({ body }) => Date.parse(body.expiresAt) - Date.parse(body.issuedAt));
  const control = lifetime(await trace(baseline, true));
  const offset = lifetime(await trace(synchronizedLifetime, true));
  const extended = lifetime(await trace(extendedLifetime, true));
  assert.deepEqual(control, ticks.map(() => 60_000));
  assert.deepEqual(offset, control);
  assert.deepEqual(extended, ticks.map(() => 61_000));
});
