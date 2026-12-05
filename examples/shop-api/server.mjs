#!/usr/bin/env node
// Shop API — a small, dependency-free demonstration service for Parity.
//
// One codebase, two behaviours. `--variant baseline` is the reference
// implementation; `--variant candidate` is "the next release", which contains
// deliberately seeded differences (see CHANGES below and README.md).
//
//   node server.mjs --variant baseline  --port 8080
//   node server.mjs --variant candidate --port 8081
//   node server.mjs --variant baseline --flags duplicate_payments,discount_not_persisted
//   node server.mjs --help
//
// State is in memory and resets on restart or `POST /__reset`.
// This is demonstration software. Do not deploy it.

import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Every seeded difference, individually switchable with --flags. */
export const CHANGES = {
  // Regressions
  price_as_string: 'GET /products/{sku} returns `price` as a string instead of a number',
  cancel_returns_200: 'DELETE /orders/{id} returns 200 with a body instead of 204',
  omit_null_phone: 'customers without a phone omit `phone` instead of returning null',
  accept_zero_quantity: 'POST /orders accepts quantity 0 (validation loosened by accident)',
  float_tax: 'invoice tax is no longer rounded to cents',
  duplicate_payments: 'POST /payments ignores Idempotency-Key and charges twice',
  discount_not_persisted: 'POST /orders/{id}/discount answers the same but never saves the discount',
  // Intentional change
  product_currency: 'products gain a `currency` field (intended, documented in the changelog)',
  // Internal change with no behavioural meaning
  random_ids: 'identifiers are random instead of sequential',
};

const USAGE = 'usage: node server.mjs [--variant baseline|candidate] [--port N] [--flags a,b] [--quiet]';

/** What `--help` prints. */
function help() {
  const width = Math.max(...Object.keys(CHANGES).map((name) => name.length));
  return [
    'Shop API: the example service for Parity. Demonstration software; do not deploy it.',
    '',
    USAGE,
    '',
    '  --variant baseline|candidate  the version to serve: the reference, or "the next release" with its seeded differences (default: baseline)',
    '  --port N                      the port on 127.0.0.1 (default: 8080; 0 takes a free one)',
    '  --flags a,b                   the seeded differences to switch on, in place of the variant\'s own (candidate: all of them; baseline: none)',
    '  --quiet                       print nothing when the server starts',
    '  -h, --help                    print this and exit',
    '',
    'Seeded differences, by the names --flags takes:',
    ...Object.entries(CHANGES).map(([name, what]) => `  ${name.padEnd(width)}  ${what}`),
    '',
    'To compare the two versions:',
    '  node server.mjs --variant baseline  --port 8080 &',
    '  node server.mjs --variant candidate --port 8081 &',
    '  parity compare',
  ].join('\n');
}

function parseArgs(argv) {
  const out = { variant: 'baseline', port: 8080, flags: null, quiet: false, help: false, adminToken: process.env.SHOP_ADMIN_TOKEN || 'demo-admin-token' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // The value an option takes: the next argument, which has to be there.
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--variant') out.variant = value();
    else if (arg === '--port') out.port = Number(value());
    else if (arg === '--flags') out.flags = value().split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--quiet') out.quiet = true;
    // An argument that is passed over would be a server other than the one that was asked for:
    // `--varient candidate` served the baseline.
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (out.help) return out;
  if (!['baseline', 'candidate'].includes(out.variant)) throw new Error(`unknown variant: ${out.variant}`);
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error('invalid --port');
  return out;
}

const CATALOG = [
  { sku: 'BOOK-001', name: 'The Pragmatic Programmer', category: 'books', price: 39.99, stock: 12, discontinued_at: null },
  { sku: 'BOOK-002', name: 'Designing Data-Intensive Applications', category: 'books', price: 44.5, stock: 0, discontinued_at: null },
  { sku: 'GAME-001', name: 'Chess Set', category: 'games', price: 24.0, stock: 40, discontinued_at: null },
  { sku: 'GAME-002', name: 'Go Board', category: 'games', price: 59.95, stock: 3, discontinued_at: null },
  { sku: 'TOOL-001', name: 'Mechanical Keyboard', category: 'tools', price: 129.0, stock: 7, discontinued_at: null },
];
const DISCOUNTS = { WELCOME10: 10, SPRING25: 25 };
const TAX_RATE = 0.19;
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

export function createShop(options = {}) {
  const variant = options.variant ?? 'baseline';
  const enabled = new Set(options.flags ?? (variant === 'candidate' ? Object.keys(CHANGES) : []));
  for (const flag of enabled) if (!(flag in CHANGES)) throw new Error(`unknown flag: ${flag}`);
  const on = (flag) => enabled.has(flag);
  const adminToken = options.adminToken ?? 'demo-admin-token';
  const startedAt = Date.now();

  let state;
  const reset = () => {
    state = { seq: 1000, customers: new Map(), orders: new Map(), payments: new Map(), idempotency: new Map() };
    // One fixed customer so stateless requests (OpenAPI-generated ones) have something to refer to.
    state.customers.set('cus_demo', {
      id: 'cus_demo', name: 'Demo Customer', email: 'demo@example.test', phone: '+49 30 000000',
      api_key: 'sk_demo_' + randomBytes(12).toString('hex'), created_at: new Date().toISOString(),
    });
  };
  reset();

  const newId = (prefix) => (on('random_ids') ? `${prefix}_${randomBytes(5).toString('hex')}` : `${prefix}_${++state.seq}`);

  class HttpError extends Error {
    constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
  }
  const invalid = (message, field) => new HttpError(422, 'validation_failed', message, field ? { field } : undefined);
  const notFound = (what) => new HttpError(404, 'not_found', `${what} not found`);

  const presentProduct = (p) => {
    const out = { ...p };
    if (on('product_currency')) out.currency = 'EUR';
    return out;
  };
  const presentCustomer = (c) => {
    const out = { ...c };
    if (on('omit_null_phone') && out.phone === null) delete out.phone;
    return out;
  };
  const totals = (order) => {
    const subtotal = round2(order.items.reduce((sum, item) => sum + item.line_total, 0));
    const percent = order.discount ? order.discount.percent : 0;
    const total = round2(subtotal * (1 - percent / 100));
    return { subtotal, total };
  };
  const presentOrder = (o) => ({ ...o, ...totals(o) });

  function validateOrder(body) {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('body must be a JSON object');
    if (typeof body.customer_id !== 'string' || body.customer_id.length === 0) throw invalid('customer_id is required', 'customer_id');
    if (!state.customers.has(body.customer_id)) throw invalid('customer does not exist', 'customer_id');
    if (!Array.isArray(body.items) || body.items.length === 0) throw invalid('items must be a non-empty array', 'items');
    if (body.items.length > 50) throw invalid('at most 50 items per order', 'items');
    if (body.note !== undefined && body.note !== null && (typeof body.note !== 'string' || body.note.length > 280)) throw invalid('note must be a string of at most 280 characters', 'note');
    return body.items.map((item, index) => {
      if (typeof item !== 'object' || item === null) throw invalid('each item must be an object', `items[${index}]`);
      const product = CATALOG.find((p) => p.sku === item.sku);
      if (!product) throw invalid('unknown sku', `items[${index}].sku`);
      const minimum = on('accept_zero_quantity') ? 0 : 1;
      if (!Number.isInteger(item.quantity) || item.quantity < minimum || item.quantity > 100) throw invalid('quantity must be an integer between 1 and 100', `items[${index}].quantity`);
      return { sku: product.sku, quantity: item.quantity, unit_price: product.price, line_total: round2(product.price * item.quantity) };
    });
  }

  const routes = [
    ['GET', /^\/health$/, () => [200, { status: 'ok', uptime_ms: Date.now() - startedAt + Math.floor(Math.random() * 1000) }]],

    ['GET', /^\/products$/, ({ query }) => {
      let items = CATALOG.slice();
      const category = query.get('category');
      if (category !== null) {
        if (!['books', 'games', 'tools'].includes(category)) throw invalid('category must be one of books, games, tools', 'category');
        items = items.filter((p) => p.category === category);
      }
      const limitRaw = query.get('limit');
      if (limitRaw !== null) {
        const limit = Number(limitRaw);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit must be an integer between 1 and 100', 'limit');
        items = items.slice(0, limit);
      }
      return [200, { items: items.map(presentProduct), total: items.length, requestId: randomUUID(), timestamp: new Date().toISOString() }];
    }],

    ['GET', /^\/products\/([^/]+)$/, ({ params }) => {
      const product = CATALOG.find((p) => p.sku === params[0]);
      if (!product) throw notFound('product');
      const out = presentProduct(product);
      if (on('price_as_string')) out.price = product.price.toFixed(2);
      return [200, out];
    }],

    // Deliberately nondeterministic in both variants: order and scores change on every call.
    ['GET', /^\/recommendations$/, () => {
      const items = CATALOG.map((p) => ({ sku: p.sku, score: Number(Math.random().toFixed(4)) })).sort(() => Math.random() - 0.5).slice(0, 3);
      return [200, { items }];
    }],

    ['POST', /^\/customers$/, ({ body }) => {
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('body must be a JSON object');
      if (typeof body.name !== 'string' || body.name.trim().length === 0 || body.name.length > 80) throw invalid('name must be a string of 1 to 80 characters', 'name');
      if (typeof body.email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email)) throw invalid('email must be a valid address', 'email');
      if (body.phone !== undefined && body.phone !== null && typeof body.phone !== 'string') throw invalid('phone must be a string or null', 'phone');
      for (const existing of state.customers.values()) {
        if (existing.email.toLowerCase() === body.email.toLowerCase()) throw new HttpError(409, 'email_taken', 'a customer with this email already exists');
      }
      const customer = {
        id: newId('cus'), name: body.name, email: body.email, phone: body.phone ?? null,
        api_key: 'sk_demo_' + randomBytes(12).toString('hex'), created_at: new Date().toISOString(),
      };
      state.customers.set(customer.id, customer);
      return [201, presentCustomer(customer), { location: `/customers/${customer.id}` }];
    }],

    ['GET', /^\/customers\/([^/]+)$/, ({ params }) => {
      const customer = state.customers.get(params[0]);
      if (!customer) throw notFound('customer');
      return [200, presentCustomer(customer)];
    }],

    ['POST', /^\/orders$/, ({ body }) => {
      const items = validateOrder(body);
      const order = { id: newId('ord'), customer_id: body.customer_id, status: 'pending', items, note: body.note ?? null, discount: null, created_at: new Date().toISOString() };
      state.orders.set(order.id, order);
      return [201, presentOrder(order), { location: `/orders/${order.id}` }];
    }],

    ['GET', /^\/orders\/([^/]+)$/, ({ params }) => {
      const order = state.orders.get(params[0]);
      if (!order) throw notFound('order');
      return [200, presentOrder(order)];
    }],

    ['DELETE', /^\/orders\/([^/]+)$/, ({ params }) => {
      const order = state.orders.get(params[0]);
      if (!order) throw notFound('order');
      if (order.status === 'paid') throw new HttpError(409, 'order_paid', 'a paid order cannot be cancelled');
      order.status = 'cancelled';
      return on('cancel_returns_200') ? [200, { id: order.id, status: 'cancelled' }] : [204, null];
    }],

    ['POST', /^\/orders\/([^/]+)\/discount$/, ({ params, body }) => {
      const order = state.orders.get(params[0]);
      if (!order) throw notFound('order');
      const code = typeof body?.code === 'string' ? body.code.toUpperCase() : '';
      if (!(code in DISCOUNTS)) throw invalid('unknown discount code', 'code');
      const discount = { code, percent: DISCOUNTS[code] };
      // The seeded bug: the handler reports success but the write is lost.
      if (!on('discount_not_persisted')) order.discount = discount;
      return [200, { applied: true, ...discount }];
    }],

    ['GET', /^\/orders\/([^/]+)\/invoice$/, ({ params }) => {
      const order = state.orders.get(params[0]);
      if (!order) throw notFound('order');
      const { total } = totals(order);
      const net = total / (1 + TAX_RATE);
      const tax = on('float_tax') ? total - net : round2(total - net);
      return [200, { order_id: order.id, net: round2(net), tax, gross: total, tax_rate: TAX_RATE }];
    }],

    ['GET', /^\/orders\/([^/]+)\/payments$/, ({ params }) => {
      if (!state.orders.has(params[0])) throw notFound('order');
      const items = [...state.payments.values()].filter((p) => p.order_id === params[0]);
      return [200, { items, total_captured: round2(items.reduce((sum, p) => sum + p.amount, 0)) }];
    }],

    ['POST', /^\/payments$/, ({ body, headers }) => {
      if (typeof body !== 'object' || body === null) throw invalid('body must be a JSON object');
      const order = state.orders.get(body.order_id);
      if (!order) throw invalid('order does not exist', 'order_id');
      if (typeof body.amount !== 'number' || !(body.amount > 0)) throw invalid('amount must be a positive number', 'amount');
      const key = headers['idempotency-key'];
      if (key && !on('duplicate_payments')) {
        const previous = state.idempotency.get(key);
        if (previous) return [200, state.payments.get(previous)];
      }
      const payment = { id: newId('pay'), order_id: order.id, amount: round2(body.amount), status: 'captured', created_at: new Date().toISOString() };
      state.payments.set(payment.id, payment);
      if (key) state.idempotency.set(key, payment.id);
      order.status = 'paid';
      return [201, payment];
    }],

    ['GET', /^\/admin\/stats$/, ({ headers }) => {
      if (headers.authorization !== `Bearer ${adminToken}`) throw new HttpError(401, 'unauthorized', 'a valid bearer token is required');
      return [200, { customers: state.customers.size, orders: state.orders.size, payments: state.payments.size }];
    }],

    // Puts the service back into its starting state. Parity calls it on both versions before a
    // comparison (`state.reset` in parity.yaml), so neither carries data left by an earlier run.
    ['POST', /^\/admin\/reset$/, ({ headers }) => {
      if (headers.authorization !== `Bearer ${adminToken}`) throw new HttpError(401, 'unauthorized', 'a valid bearer token is required');
      reset();
      return [200, { reset: true }];
    }],

    ['GET', /^\/export$/, ({ query }) => {
      const rows = Math.min(Number(query.get('rows') ?? 1000) || 0, 200000);
      const items = Array.from({ length: rows }, (_, i) => ({ row: i, sku: CATALOG[i % CATALOG.length].sku, quantity: (i % 7) + 1, note: 'x'.repeat(40) }));
      return [200, { rows, items }];
    }],

    ['GET', /^\/slow$/, async ({ query }) => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(Number(query.get('ms') ?? 1000) || 0, 30000)));
      return [200, { waited: true }];
    }],

    ['POST', /^\/__reset$/, () => { reset(); return [200, { reset: true }]; }],
  ];

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1_000_000) throw new HttpError(413, 'payload_too_large', 'request body is too large');
      chunks.push(chunk);
    }
    if (size === 0) return undefined;
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid_json', 'request body is not valid JSON');
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, body, extra = {}) => {
      const headers = { 'x-request-id': randomUUID(), 'x-shop-variant': variant, ...extra };
      if (body === null || body === undefined) {
        res.writeHead(status, headers);
        res.end();
        return;
      }
      res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      let allowed = false;
      for (const [method, pattern, handler] of routes) {
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        allowed = true;
        if (method !== req.method) continue;
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : undefined;
        const [status, payload, headers] = await handler({ params: match.slice(1).map(decodeURIComponent), query: url.searchParams, body, headers: req.headers });
        return send(status, payload, headers);
      }
      if (allowed) return send(405, { error: { code: 'method_not_allowed', message: `${req.method} is not supported here` } });
      return send(404, { error: { code: 'not_found', message: 'no such route' } });
    } catch (error) {
      if (error instanceof HttpError) {
        return send(error.status, { error: { code: error.code, message: error.message, ...(error.details ?? {}) } });
      }
      console.error(error);
      return send(500, { error: { code: 'internal_error', message: 'unexpected error' } });
    }
  }

  return { server: createServer(handle), enabled: [...enabled], variant };
}

/**
 * Whether this file is the program being run, rather than a module something else imported.
 * The path it was started by may go through a symbolic link (`/tmp` on macOS) or hold
 * characters a URL writes differently (a space), so the two are compared as files.
 */
function startedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedDirectly()) {
  // A server that cannot start says why and exits with an error: never silently.
  const fail = (message) => {
    console.error(`shop-api: ${message}`);
    process.exit(1);
  };
  let args;
  let shop;
  try {
    args = parseArgs(process.argv.slice(2));
    // Asked what it takes, it says so and starts nothing.
    if (args.help) {
      console.log(help());
      process.exit(0);
    }
    shop = createShop({ variant: args.variant, flags: args.flags ?? undefined, adminToken: args.adminToken });
  } catch (error) {
    fail(`${error.message} (${USAGE}; --help says more)`);
  }
  shop.server.on('error', (error) => {
    fail(error.code === 'EADDRINUSE' ? `port ${args.port} is already in use; choose another with --port` : `cannot listen on port ${args.port}: ${error.message}`);
  });
  shop.server.listen(args.port, '127.0.0.1', () => {
    if (!args.quiet) {
      console.log(`shop-api (${args.variant}) listening on http://127.0.0.1:${shop.server.address().port}`);
      if (shop.enabled.length) console.log(`  seeded differences: ${shop.enabled.join(', ')}`);
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shop.server.close(() => process.exit(0)));
}
