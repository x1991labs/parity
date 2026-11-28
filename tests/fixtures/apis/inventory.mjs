// "Inventory" — a sample API described by a Swagger 2.0 document that it serves itself.
//
// It stands for older, framework-generated services: a `basePath`, body parameters,
// `definitions`, numeric identifiers, HTTP Basic authentication, and the description
// published at /swagger.json rather than kept in the repository. Written for Parity's
// benchmarks; independent of every other sample.
import http from 'node:http';

export const CHANGES = {
  quantity_as_string: 'GET /items/{itemId} returns `quantity` as a string',
  adjust_not_saved: 'POST /items/{itemId}/adjust answers with the new quantity but does not store it',
  missing_is_400: 'GET /items/{itemId} answers 400 instead of 404 for an unknown item',
  price_rounding: 'prices are rounded to one decimal instead of two',
  warehouse_dropped: 'GET /items/{itemId} no longer includes `warehouse_id`',
};
export const NOISE = { id_offset: 'identifiers start from a different number' };

export const SWAGGER = {
  swagger: '2.0',
  info: { title: 'Inventory', version: '1.4' },
  basePath: '/api/v1',
  consumes: ['application/json'],
  produces: ['application/json'],
  securityDefinitions: { basic: { type: 'basic' } },
  paths: {
    '/warehouses': {
      post: {
        parameters: [{ in: 'body', name: 'body', required: true, schema: { $ref: '#/definitions/NewWarehouse' } }],
        responses: { 201: { description: 'created', schema: { $ref: '#/definitions/Warehouse' } } },
      },
      get: { responses: { 200: { description: 'ok' } } },
    },
    '/warehouses/{warehouseId}': {
      parameters: [{ name: 'warehouseId', in: 'path', required: true, type: 'integer' }],
      get: { responses: { 200: { description: 'ok', schema: { $ref: '#/definitions/Warehouse' } } } },
    },
    '/items': {
      post: {
        parameters: [{ in: 'body', name: 'body', required: true, schema: { $ref: '#/definitions/NewItem' } }],
        responses: { 201: { description: 'created', schema: { $ref: '#/definitions/Item' } } },
      },
      get: {
        parameters: [{ name: 'min_quantity', in: 'query', type: 'integer', minimum: 0 }],
        responses: { 200: { description: 'ok' } },
      },
    },
    '/items/{itemId}': {
      parameters: [{ name: 'itemId', in: 'path', required: true, type: 'integer' }],
      get: { responses: { 200: { description: 'ok', schema: { $ref: '#/definitions/Item' } } } },
      delete: { responses: { 204: { description: 'deleted' } } },
    },
    '/items/{itemId}/adjust': {
      parameters: [{ name: 'itemId', in: 'path', required: true, type: 'integer' }],
      post: {
        parameters: [{ in: 'body', name: 'body', required: true, schema: { $ref: '#/definitions/Adjustment' } }],
        responses: { 200: { description: 'ok', schema: { $ref: '#/definitions/Item' } } },
      },
    },
  },
  definitions: {
    NewWarehouse: { type: 'object', required: ['name'], properties: { name: { type: 'string', example: 'North' } } },
    Warehouse: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
    NewItem: {
      type: 'object',
      required: ['name', 'warehouse_id', 'price'],
      properties: {
        name: { type: 'string', example: 'Widget' },
        warehouse_id: { type: 'integer', example: 1 },
        price: { type: 'number', minimum: 0, example: 12.345 },
        quantity: { type: 'integer', minimum: 0, maximum: 100000, example: 7 },
      },
    },
    Item: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, warehouse_id: { type: 'integer' }, price: { type: 'number' }, quantity: { type: 'integer' } } },
    Adjustment: { type: 'object', required: ['delta'], properties: { delta: { type: 'integer', example: 5 } } },
  },
};

export const ROUTES = Object.entries(SWAGGER.paths).flatMap(([path, item]) =>
  Object.keys(item).filter((key) => key !== 'parameters').map((method) => `${method.toUpperCase()} ${SWAGGER.basePath}${path}`),
);

export function createInventory(options = {}) {
  const on = (flag) => (options.flags ?? []).includes(flag);
  const credentials = Buffer.from(`${options.username ?? 'stock'}:${options.password ?? 'stock-demo-password'}`).toString('base64');
  let state;
  const reset = () => { state = { seq: on('id_offset') ? 5000 : 1, warehouses: new Map(), items: new Map() }; };
  reset();
  const money = (n) => (on('price_rounding') ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100);
  const show = (item) => {
    const out = { ...item, price: money(item.price), quantity: on('quantity_as_string') ? String(item.quantity) : item.quantity };
    if (on('warehouse_dropped')) delete out.warehouse_id;
    return out;
  };
  const integer = (text) => (/^\d+$/.test(text) ? Number(text) : null);

  const routes = [
    ['POST', /^\/admin\/reset$/, () => { reset(); return [200, { reset: true }]; }],
    ['POST', /^\/warehouses$/, ({ body }) => {
      if (typeof body?.name !== 'string' || !body.name) return [422, { error: 'name is required' }];
      const warehouse = { id: state.seq++, name: body.name };
      state.warehouses.set(warehouse.id, warehouse);
      return [201, warehouse];
    }],
    ['GET', /^\/warehouses$/, () => [200, { items: [...state.warehouses.values()] }]],
    ['GET', /^\/warehouses\/([^/]+)$/, ({ params }) => {
      const warehouse = state.warehouses.get(integer(params[0]));
      return warehouse ? [200, warehouse] : [404, { error: 'warehouse not found' }];
    }],
    ['POST', /^\/items$/, ({ body }) => {
      if (typeof body?.name !== 'string' || !body.name) return [422, { error: 'name is required' }];
      if (!state.warehouses.has(body.warehouse_id)) return [422, { error: 'warehouse does not exist' }];
      if (typeof body.price !== 'number' || body.price < 0) return [422, { error: 'price must be a non-negative number' }];
      const quantity = body.quantity ?? 0;
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 100000) return [422, { error: 'quantity is out of range' }];
      const item = { id: state.seq++, name: body.name, warehouse_id: body.warehouse_id, price: body.price, quantity };
      state.items.set(item.id, item);
      return [201, show(item)];
    }],
    ['GET', /^\/items$/, ({ query }) => {
      const min = Number(query.get('min_quantity') ?? 0);
      if (!Number.isInteger(min) || min < 0) return [422, { error: 'min_quantity must be a non-negative integer' }];
      return [200, { items: [...state.items.values()].filter((i) => i.quantity >= min).map(show) }];
    }],
    ['GET', /^\/items\/([^/]+)$/, ({ params }) => {
      const item = state.items.get(integer(params[0]));
      return item ? [200, show(item)] : [on('missing_is_400') ? 400 : 404, { error: 'item not found' }];
    }],
    ['DELETE', /^\/items\/([^/]+)$/, ({ params }) => (state.items.delete(integer(params[0])) ? [204, null] : [404, { error: 'item not found' }])],
    ['POST', /^\/items\/([^/]+)\/adjust$/, ({ params, body }) => {
      const item = state.items.get(integer(params[0]));
      if (!item) return [404, { error: 'item not found' }];
      if (!Number.isInteger(body?.delta)) return [422, { error: 'delta must be an integer' }];
      const next = { ...item, quantity: item.quantity + body.delta };
      if (next.quantity < 0) return [409, { error: 'not enough stock' }];
      if (!on('adjust_not_saved')) state.items.set(item.id, next);
      return [200, show(next)];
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
      // The description is public, as it usually is; everything else needs credentials.
      if (req.method === 'GET' && url.pathname === '/swagger.json') return send(200, SWAGGER);
      if (req.headers.authorization !== `Basic ${credentials}`) return send(401, { error: 'authentication required' });
      if (!url.pathname.startsWith('/api/v1')) return send(404, { error: 'no such route' });
      const path = url.pathname.slice('/api/v1'.length);
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { return send(400, { error: 'invalid JSON' }); }
      for (const [method, pattern, handler] of routes) {
        const match = req.method === method && pattern.exec(path);
        if (match) return send(...handler({ params: match.slice(1), body, query: url.searchParams }));
      }
      send(404, { error: 'no such route' });
    });
  });
  return { server };
}
