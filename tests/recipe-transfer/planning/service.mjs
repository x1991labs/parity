// The HTTP service computes each transition. Its observer reads held state
// directly, independently of all HTTP representations and engine assertions.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';

const load = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url)));
export const cases = load('cases.json').slice(0, 6);
const oracle = load('oracle.json');
export const targets = (id) => oracle[id];
const at = (v, p) =>
  p
    .split('/')
    .slice(1)
    .reduce((a, k) => a?.[k], v);
function set(v, p, val) {
  const keys = p.split('/').slice(1);
  const key = keys.pop();
  keys.reduce((a, k) => a[k], v)[key] = val;
}
const bookkeeping = {
  A: ['/auditCount', '/recordedAt'],
  B: ['/revision', '/viewCount'],
  C: ['/receiptSequence', '/observedAt'],
  D: ['/changeTicket', '/lastWrite'],
  E: ['/readCount', '/sampleInstant'],
  F: ['/clock', '/etag'],
};
const day = 86400000;
function action(r, data, body) {
  let v = data;
  switch (r.case) {
    case 'A':
      v.autoRenew = body.autoRenew;
      break;
    case 'B':
      v.remaining -= body.seats;
      v.state = v.remaining === 0 ? 'full' : 'open';
      break;
    case 'C':
      v.appliedCredit = body.credit;
      v.payable = Math.max(0, v.payable - body.credit);
      break;
    case 'D':
      v.copies = body.copies;
      v.shippingCredit = v.copies >= 4 ? 5 : 0;
      break;
    case 'E':
      v.lastGate = body.gate;
      v.entries++;
      break;
    case 'F':
      v.loan.expiresOn = new Date(Date.parse(v.loan.expiresOn) + day * 7 * body.weeks).toISOString().slice(0, 10);
      v.loan.renewals++;
      break;
    default:
      throw new Error('unknown service');
  }
  for (const p of bookkeeping[r.case]) if (p !== '/readCount') set(v, p, at(r.after, p));
}
export async function service(row) {
  const log = [];
  let id, data, mode, seed, applied, beforeRead, afterRead, actionWorked, written, marker;
  const desired = 'Sample ' + row.case + ' record';
  function reset(nextSeed, trial = 'stable') {
    id = undefined;
    data = undefined;
    seed = nextSeed;
    mode = trial;
    applied = 0;
    beforeRead = false;
    afterRead = false;
    actionWorked = false;
    written = false;
    marker = undefined;
    log.length = 0;
  }
  function representation() {
    const view = structuredClone(data);
    if (mode === 'drift') {
      for (const p of bookkeeping[row.case]) {
        const x = at(view, p);
        set(
          view,
          p,
          typeof x === 'number' ? x + seed : new Date(Date.parse(x) + day).toISOString().replace('.000Z', 'Z'),
        );
      }
    }
    return { id, label: marker, ...view };
  }
  function observe() {
    const sideCorrect = targets(row.case).every((p) => at(data, p) === at(row.after, p));
    return {
      id,
      marker,
      initialRead: beforeRead,
      finalRead: afterRead,
      actionWorked,
      applied,
      actual: Object.fromEntries(targets(row.case).map((p) => [p, at(data, p)])),
      complete: !!id && marker === desired && beforeRead && afterRead && actionWorked && sideCorrect,
      damaged:
        !!id &&
        marker === desired &&
        beforeRead &&
        afterRead &&
        actionWorked &&
        applied === 1 &&
        targets(row.case).every((p) => at(data, p) === at(p === mode ? row.before : row.after, p)),
    };
  }
  async function dispatch(method, route, body) {
    if (route === '/items') {
      if (method === 'GET') return [200, id ? [representation()] : []];
      if (method === 'POST' && !id && typeof body?.label === 'string') {
        id = body.id ?? 'observed-subject-' + seed;
        marker = body.label;
        data = structuredClone(row.before);
        if (row.case === 'E') data.readCount--;
        return [201, representation()];
      }
      return [409, {}];
    }
    if (!id || route !== '/items/' + id) return [404, { error: 'missing item' }];
    if (method === 'GET') {
      if (row.case === 'E') data.readCount++;
      if (!written) beforeRead = targets(row.case).every((p) => at(data, p) === at(row.before, p));
      else afterRead = true;
      return [200, representation()];
    }
    if (method === 'PATCH' && !written && JSON.stringify(body) === JSON.stringify(row.submitted)) {
      action(row, data, body);
      written = true;
      actionWorked = targets(row.case).every((p) => at(data, p) === at(row.after, p));
      const acknowledgement = representation();
      if (mode.startsWith('/') && actionWorked) {
        set(data, mode, at(row.before, mode));
        applied++;
      }
      return [200, acknowledgement];
    }
    return [422, { error: 'unavailable action' }];
  }
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const b of req) chunks.push(b);
      const content = Buffer.concat(chunks).toString();
      const body = content ? JSON.parse(content) : undefined;
      const [status, response] = await dispatch(req.method, req.url, body);
      log.push({ method: req.method, path: req.url, status });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response));
    } catch (err) {
      res.writeHead(500);
      res.end('fixture error');
      throw err;
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  reset(10);
  return {
    url,
    log,
    reset,
    observe,
    async record() {
      reset(10);
      const entries = [];
      async function send(method, path, body) {
        const result = await fetch(url + path, {
          method,
          headers: { 'content-type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
        });
        assert(result.ok);
        const text = await result.text();
        entries.push({
          startedDateTime: '2030-04-01T10:00:00Z',
          time: 0,
          request: {
            method,
            url: 'http://synthetic.example' + path,
            httpVersion: 'HTTP/1.1',
            headers: [],
            queryString: [],
            ...(body ? { postData: { mimeType: 'application/json', text: JSON.stringify(body) } } : {}),
          },
          response: {
            status: result.status,
            statusText: '',
            httpVersion: 'HTTP/1.1',
            headers: [],
            content: { mimeType: 'application/json', size: Buffer.byteLength(text), text },
          },
          cache: {},
          timings: { send: 0, wait: 0, receive: 0 },
        });
        return JSON.parse(text);
      }
      const record = await send('POST', '/items', { label: desired });
      const path = '/items/' + record.id;
      const before = await send('GET', path);
      await send('PATCH', path, row.submitted);
      const after = await send('GET', path);
      for (const [actual, expected] of [
        [before, row.before],
        [after, row.after],
      ]) {
        const { id, label, ...values } = actual;
        assert.deepEqual(values, expected);
      }
      assert(observe().complete);
      return { log: { version: '1.2', creator: { name: 'Synthetic demonstration', version: '1' }, entries } };
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
