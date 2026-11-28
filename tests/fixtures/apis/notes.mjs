// "Notes" — a sample API with NO description document.
//
// It stands for the many services that have no OpenAPI file: the only way to learn
// its requests is to watch it being used. Authenticated with an API key header,
// stateful, with identifiers the server generates. Written for Parity's benchmarks;
// independent of every other sample.
import http from 'node:http';
import { randomBytes } from 'node:crypto';

/** Behavioural regressions that can be switched on in a candidate. */
export const CHANGES = {
  pin_not_saved: 'PATCH /notes/{id} accepts `pinned` and answers with it, but does not store it',
  archived_listed: 'GET /notebooks/{id}/notes includes archived notes',
  delete_returns_200: 'DELETE /notes/{id} answers 200 with a body instead of 204',
  count_off_by_one: 'GET /notebooks/{id} reports one note too many',
  title_trimmed: 'POST /notebooks/{id}/notes stores the title cut to 20 characters',
};
/** Not a regression: identifiers take another form. */
export const NOISE = { random_ids: 'identifiers are random instead of sequential' };

export const ROUTES = [
  'POST /notebooks', 'GET /notebooks', 'GET /notebooks/{id}', 'POST /notebooks/{id}/notes',
  'GET /notebooks/{id}/notes', 'GET /notes/{id}', 'PATCH /notes/{id}', 'DELETE /notes/{id}', 'POST /admin/reset', 'GET /admin/counts',
];

export function createNotes(options = {}) {
  const on = (flag) => (options.flags ?? []).includes(flag);
  const apiKey = options.apiKey ?? 'notes-demo-key';
  let state;
  const reset = () => { state = { seq: 100, notebooks: new Map(), notes: new Map() }; };
  reset();
  const id = (prefix) => (on('random_ids') ? `${prefix}_${randomBytes(4).toString('hex')}` : `${prefix}_${++state.seq}`);
  const count = (notebook) => [...state.notes.values()].filter((n) => n.notebook_id === notebook.id && !n.archived).length;
  const showNotebook = (n) => ({ ...n, note_count: count(n) + (on('count_off_by_one') ? 1 : 0) });

  const routes = [
    ['POST', /^\/admin\/reset$/, () => { reset(); return [200, { reset: true }]; }],
    ['GET', /^\/admin\/counts$/, () => [200, { notebooks: state.notebooks.size, notes: state.notes.size }]],
    ['POST', /^\/notebooks$/, ({ body }) => {
      if (typeof body?.name !== 'string' || !body.name) return [422, { error: 'name is required' }];
      const notebook = { id: id('nb'), name: body.name, created_at: new Date().toISOString() };
      state.notebooks.set(notebook.id, notebook);
      return [201, showNotebook(notebook)];
    }],
    ['GET', /^\/notebooks$/, () => [200, { items: [...state.notebooks.values()].map(showNotebook) }]],
    ['GET', /^\/notebooks\/([^/]+)$/, ({ params }) => {
      const notebook = state.notebooks.get(params[0]);
      return notebook ? [200, showNotebook(notebook)] : [404, { error: 'notebook not found' }];
    }],
    ['POST', /^\/notebooks\/([^/]+)\/notes$/, ({ params, body }) => {
      if (!state.notebooks.has(params[0])) return [404, { error: 'notebook not found' }];
      if (typeof body?.title !== 'string' || !body.title) return [422, { error: 'title is required' }];
      const note = {
        id: id('note'), notebook_id: params[0], title: on('title_trimmed') ? body.title.slice(0, 20) : body.title,
        text: body.text ?? '', pinned: false, archived: false, updated_at: new Date().toISOString(),
      };
      state.notes.set(note.id, note);
      return [201, note];
    }],
    ['GET', /^\/notebooks\/([^/]+)\/notes$/, ({ params }) => {
      if (!state.notebooks.has(params[0])) return [404, { error: 'notebook not found' }];
      const items = [...state.notes.values()].filter((n) => n.notebook_id === params[0] && (on('archived_listed') || !n.archived));
      return [200, { items, total: items.length }];
    }],
    ['GET', /^\/notes\/([^/]+)$/, ({ params }) => {
      const note = state.notes.get(params[0]);
      return note ? [200, note] : [404, { error: 'note not found' }];
    }],
    ['PATCH', /^\/notes\/([^/]+)$/, ({ params, body }) => {
      const note = state.notes.get(params[0]);
      if (!note) return [404, { error: 'note not found' }];
      const next = { ...note, ...Object.fromEntries(Object.entries(body ?? {}).filter(([k]) => ['title', 'text', 'pinned', 'archived'].includes(k))), updated_at: new Date().toISOString() };
      state.notes.set(note.id, on('pin_not_saved') ? { ...next, pinned: note.pinned } : next);
      return [200, next];
    }],
    ['DELETE', /^\/notes\/([^/]+)$/, ({ params }) => {
      if (!state.notes.delete(params[0])) return [404, { error: 'note not found' }];
      return on('delete_returns_200') ? [200, { deleted: true }] : [204, null];
    }],
  ];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const send = (status, body) => {
        res.writeHead(status, body === null ? {} : { 'content-type': 'application/json' });
        res.end(body === null ? undefined : JSON.stringify(body));
      };
      if (req.headers['x-api-key'] !== apiKey) return send(401, { error: 'a valid X-API-Key is required' });
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { return send(400, { error: 'invalid JSON' }); }
      for (const [method, pattern, handler] of routes) {
        const match = req.method === method && pattern.exec(url.pathname);
        if (match) return send(...handler({ params: match.slice(1), body, query: url.searchParams }));
      }
      send(404, { error: 'no such route' });
    });
  });
  return { server, apiKey };
}

/**
 * Uses the API the way its front end would and returns what a browser's network panel
 * would export: a HAR recording of real requests and the real responses to them.
 */
export async function recordSession(baseUrl, apiKey = 'notes-demo-key') {
  const entries = [];
  const call = async (method, path, body) => {
    const headers = { 'X-API-Key': apiKey, 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) };
    const response = await fetch(baseUrl + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await response.text();
    entries.push({
      startedDateTime: new Date().toISOString(),
      request: {
        method, url: baseUrl + path, httpVersion: 'HTTP/1.1',
        headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
        queryString: [], ...(body ? { postData: { mimeType: 'application/json', text: JSON.stringify(body) } } : {}),
      },
      response: { status: response.status, content: { mimeType: response.headers.get('content-type') ?? '', text } },
    });
    return text ? JSON.parse(text) : null;
  };
  const notebook = await call('POST', '/notebooks', { name: 'Research' });
  await call('GET', '/notebooks');
  const first = await call('POST', `/notebooks/${notebook.id}/notes`, { title: 'A first note with a fairly long title', text: 'hello' });
  const second = await call('POST', `/notebooks/${notebook.id}/notes`, { title: 'Second', text: 'world' });
  await call('PATCH', `/notes/${first.id}`, { pinned: true });
  await call('GET', `/notes/${first.id}`);
  await call('PATCH', `/notes/${second.id}`, { archived: true });
  await call('GET', `/notebooks/${notebook.id}/notes`);
  await call('GET', `/notebooks/${notebook.id}`);
  await call('DELETE', `/notes/${second.id}`);
  return JSON.stringify({ log: { version: '1.2', creator: { name: 'parity-benchmark', version: '1' }, entries } }, null, 1);
}
