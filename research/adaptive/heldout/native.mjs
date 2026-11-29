import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer, request, Agent } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const sides = ['baseline', 'candidate'];
const idPattern = /^[a-zA-Z0-9_-]{1,64}$/;
const bytesLimit = 128 * 1024;
const requestLimit = 24;
const allowedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH']);
const marker = 'x-parity-eval-receipt';
const stepHeader = 'x-parity-eval-step';

export const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const adapterPath = (op) => `/fixture/${op.id}${op.path}`;
const own = (value, name) => value && Object.hasOwn(value, name);
const jsonObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const attr = (record, parts) => parts.reduce((value, key) => own(value, key) ? value[key] : undefined, record);

function pointer(name) {
  if (!/^\$(?:\.[a-zA-Z_][\w-]*|\[\d+\])+$/.test(name)) throw new Error('Unsafe catalog output path.');
  return name.slice(1).replace(/\[(\d+)\]/g, '.$1').slice(1).split('.');
}

function permittedCatalog(catalog) {
  const seen = new Set();
  for (const op of catalog) {
    if (!idPattern.test(op.id) || seen.has(op.id) || !allowedMethods.has(op.method) ||
      !/^\/(?:[a-zA-Z0-9_.\/-]|\{[a-zA-Z0-9_-]+\})+$/.test(op.path) || op.path.includes('..') ||
      !Number.isInteger(op.status) || op.status < 200 || op.status > 299) throw new Error('Invalid operation allowlist.');
    seen.add(op.id);
    const pathInputs = [...op.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    for (const [slot, input] of Object.entries(op.inputs ?? {})) {
      if (!idPattern.test(slot) || !['path', 'query', 'body'].includes(input.location) ||
        (input.location === 'path' && !pathInputs.includes(slot)) ||
        (input.into && (!Array.isArray(input.into) || !input.into.length ||
          input.into.some((part) => typeof part !== 'string' || !idPattern.test(part) ||
            ['__proto__', 'constructor', 'prototype'].includes(part))))) throw new Error('Invalid authorized input slot.');
    }
    if (pathInputs.some((slot) => op.inputs[slot]?.location !== 'path')) throw new Error('Undeclared fixture URL slot.');
    for (const [alias, output] of Object.entries(op.outputs ?? {})) {
      if (!idPattern.test(alias)) throw new Error('Invalid authorized output alias.');
      pointer(output.path);
    }
  }
}

function qualifiedOrigin(origin) {
  const parsed = new URL(origin);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port ||
      parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('An application adapter must own a loopback HTTP listener.');
  }
  return parsed;
}

function nativeRequest(origin, method, pathname, body, headers) {
  return new Promise((resolve, reject) => {
    const agent = new Agent({ keepAlive: false });
    const requestBody = body === undefined ? null : JSON.stringify(body);
    const req = request({
      protocol: 'http:', hostname: '127.0.0.1', port: origin.port,
      path: pathname, method, agent,
      headers: { Accept: 'application/json', ...(requestBody === null ? {} : { 'Content-Type': 'application/json' }), ...headers },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > bytesLimit) res.destroy(new Error('Application response exceeded the byte limit.'));
        else chunks.push(chunk);
      });
      res.once('error', reject);
      res.once('end', () => {
        try {
          resolve({ status: res.statusCode, body: size ? JSON.parse(Buffer.concat(chunks)) : null });
        } catch {
          resolve({ status: res.statusCode, body: null });
        }
      });
    });
    req.setTimeout(3_000, () => req.destroy(new Error('Application request timed out.')));
    req.once('error', reject);
    req.end(requestBody);
  });
}

async function readBody(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > bytesLimit) throw new Error('Request exceeded the byte limit.');
    chunks.push(chunk);
  }
  return size ? JSON.parse(Buffer.concat(chunks)) : undefined;
}

function setSlot(current, keys, value) {
  const final = keys.at(-1);
  let parent = current;
  for (const key of keys.slice(0, -1)) {
    if (!own(parent, key)) parent[key] = {};
    if (!jsonObject(parent[key]) && !Array.isArray(parent[key])) throw new Error('Invalid fixture body template.');
    parent = parent[key];
  }
  parent[final] = value;
}

function exact(wanted, got, variable = []) {
  function verify(template, actual, isDynamic) {
    if (isDynamic) return ['string', 'number', 'boolean'].includes(typeof actual) && String(actual).length <= 240;
    if (Array.isArray(template)) return Array.isArray(actual) && template.length === actual.length &&
      template.every((value, index) => verify(value, actual[index], false));
    if (jsonObject(template)) {
      return jsonObject(actual) && Object.keys(template).length === Object.keys(actual).length &&
        Object.entries(template).every(([key, value]) => own(actual, key) && verify(value, actual[key], false));
    }
    return template === actual;
  }
  if (!variable.length) return verify(wanted, got, false);
  if (!jsonObject(got) || !jsonObject(wanted)) return false;
  const body = structuredClone(got);
  const projected = structuredClone(wanted);
  for (const parts of variable) {
    const actual = attr(got, parts);
    if (!verify(null, actual, true)) return false;
    setSlot(body, parts, null);
    setSlot(projected, parts, null);
  }
  return verify(projected, body, false);
}

function requestedQuery(op, args) {
  const values = { ...(op.query ?? {}) };
  for (const [slot, input] of Object.entries(op.inputs)) {
    if (input.location === 'query') values[input.into?.[0] ?? slot] = args[slot];
  }
  return values;
}

function observedOutputs(op, body) {
  return Object.fromEntries(Object.entries(op.outputs ?? {}).flatMap(([alias, output]) => {
    let value = attr(body, pointer(output.path));
    if (output.removePrefix) value = typeof value === 'string' && value.startsWith(output.removePrefix)
      ? value.slice(output.removePrefix.length) : undefined;
    return ['string', 'number', 'boolean'].includes(typeof value) && String(value).length <= 240 ? [[alias, value]] : [];
  }));
}

async function proxy(app, catalog, records, fault, authorize) {
  const origin = qualifiedOrigin(app.origin);
  const endpoints = catalog.map((op) => {
    const pieces = adapterPath(op).split(/(\{[a-zA-Z0-9_-]+\})/);
    const names = pieces.filter((part) => part.startsWith('{')).map((part) => part.slice(1, -1));
    const expression = pieces.map((part) => part.startsWith('{') ? '([^/]+)' : escape(part)).join('');
    return { op, names, regex: new RegExp(`^${expression}$`) };
  });
  let attempted = 0;
  let broken = false;
  const server = createServer(async (req, res) => {
    const send = (status, payload, index) => {
      res.statusCode = status;
      if (index !== undefined) res.setHeader(marker, String(index));
      if (payload !== null) res.setHeader('content-type', 'application/json');
      res.end(payload === null ? undefined : JSON.stringify(payload));
    };
    if (++attempted > requestLimit) {
      send(429, { error: 'fixture budget' });
      return;
    }
    try {
      const at = new URL(req.url, 'http://127.0.0.1');
      const matched = endpoints.find(({ op, regex }) => op.method === req.method && regex.test(at.pathname));
      if (!matched || (!matched.op.read && !authorize)) {
        send(403, { error: 'outside fixture scope' });
        return;
      }
      const { op, regex, names } = matched;
      const args = Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(regex.exec(at.pathname)[i + 1])]));
      if (Object.values(args).some((value) => !/^[a-zA-Z0-9_-]{1,240}$/.test(value))) {
        send(422, { error: 'invalid fixture reference' });
        return;
      }
      const body = await readBody(req);
      const variable = Object.entries(op.inputs).filter(([, input]) => input.location === 'body')
        .map(([name, input]) => input.into ?? [name]);
      if (!exact(op.body ?? (variable.length ? {} : undefined), body, variable)) {
        send(422, { error: 'outside authorized fixture payload' });
        return;
      }
      for (const [name, input] of Object.entries(op.inputs)) {
        if (input.location === 'body') args[name] = attr(body, input.into ?? [name]);
        else if (input.location === 'query') args[name] = at.searchParams.get(input.into?.[0] ?? name);
      }
      const query = requestedQuery(op, args);
      const actualQuery = [...at.searchParams].sort();
      const allowedQuery = Object.entries(query).map(([name, value]) => [name, String(value)]).sort();
      if (JSON.stringify(actualQuery) !== JSON.stringify(allowedQuery)) {
        send(422, { error: 'outside authorized fixture query' });
        return;
      }
      const pathname = op.path.replace(/\{([^}]+)\}/g, (_, name) => encodeURIComponent(args[name]));
      const target = pathname + (actualQuery.length ? '?' + new URLSearchParams(actualQuery) : '');
      const response = await nativeRequest(origin, op.method, target, body, app.headers ?? {});
      const outputs = response.status === op.status ? observedOutputs(op, response.body) : {};
      const receipt = { operation: op.id, status: response.status, body: response.body,
        request: { path: pathname, body, args }, outputs, step: req.headers[stepHeader] ?? null, overlaid: false };
      const index = records.push(receipt) - 1;
      let payload = response.body;
      if (fault?.operation === op.id && response.status === op.status && own(response.body, fault.key)) {
        payload = { ...response.body, [fault.key]: fault.replacement };
        receipt.overlaid = true;
      }
      if (jsonObject(payload) && Object.keys(outputs).length) payload = { ...payload, __parity_evaluation: outputs };
      send(response.status, payload, index);
    } catch {
      broken = true;
      send(502, { error: 'fixture observation failed' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    issues: () => ({ attempted, broken }),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

export function compile(trial, proposal, authorize) {
  if (!jsonObject(proposal) || !Array.isArray(proposal.steps) || proposal.steps.length < 1 || proposal.steps.length > 4) {
    throw new Error('A proposed workflow must have one to four steps.');
  }
  const used = new Set();
  const stages = proposal.steps.map((stage, index) => {
    const op = trial.catalog.find((entry) => entry.id === stage.operation);
    if (!op || used.has(op.id) || (!op.read && !authorize)) throw new Error('The proposed workflow is outside the fixture scope.');
    used.add(op.id);
    if (!jsonObject(stage.bindings) || Object.keys(op.inputs).length !== Object.keys(stage.bindings).length ||
      Object.keys(op.inputs).some((name) => !own(stage.bindings, name))) throw new Error('Incomplete trusted bindings.');
    const refs = {};
    for (const [name, spec] of Object.entries(stage.bindings)) {
      const producer = trial.catalog.find((entry) => entry.id === proposal.steps[spec.step]?.operation);
      if (!Number.isInteger(spec.step) || spec.step >= index || spec.step < 0 ||
        !producer || !Object.hasOwn(producer.outputs, spec.output)) throw new Error('A binding must cite a declared earlier output.');
      refs[name] = `{{receipt_${spec.step}_${spec.output}}}`;
    }
    const body = structuredClone(op.body ?? {});
    for (const [name, spec] of Object.entries(op.inputs)) {
      if (spec.location === 'body') setSlot(body, spec.into ?? [name], refs[name]);
    }
    const query = requestedQuery(op, refs);
    const final = index === proposal.steps.length - 1 && op.id === trial.target;
    const cited = new Set(proposal.steps.slice(index + 1).flatMap((later) => Object.values(later.bindings))
      .filter((reference) => reference.step === index).map((reference) => reference.output));
    const extract = Object.fromEntries(Object.keys(op.outputs).filter((name) => cited.has(name)).map((name) =>
      [`receipt_${index}_${name}`, { path: `$.__parity_evaluation.${name}`, correlate: false }]));
    return {
      id: `receipt-${index}`, name: op.id, compare: final, expect: { status: op.status }, extract,
      request: {
        method: op.method, path: adapterPath(op).replace(/\{([^}]+)\}/g, (_, name) => refs[name]),
        headers: { [stepHeader]: String(index) }, ...(Object.keys(body).length ? { body } : {}),
        ...(Object.keys(query).length ? { query } : {}),
      },
    };
  });
  return { name: 'Verified native application workflow', steps: stages };
}

export function openapi(catalog) {
  const paths = {};
  for (const op of catalog) {
    const parameters = Object.entries(op.inputs).filter(([, input]) => input.location !== 'body')
      .map(([name, input]) => ({ name: input.into?.[0] ?? name, in: input.location, required: true,
        description: input.title, schema: { type: 'string' } }));
    for (const [name, value] of Object.entries(op.query ?? {})) parameters.push({
      name, in: 'query', required: true, schema: { type: 'string', example: value },
    });
    const body = op.body ?? {};
    const bodyFields = Object.entries(op.inputs).filter(([, input]) => input.location === 'body');
    const fields = Object.fromEntries(Object.entries(body).map(([key, value]) => [key, {
      type: Array.isArray(value) ? 'array' : (value === null ? 'string' : typeof value), example: value,
    }]));
    for (const [name, input] of bodyFields) if (!input.into || input.into.length === 1) fields[input.into?.[0] ?? name] = {
      ...fields[input.into?.[0] ?? name], type: 'string', description: input.title,
    };
    paths[adapterPath(op)] = { [op.method.toLowerCase()]: {
      operationId: op.id, summary: op.title, parameters,
      ...(Object.keys(fields).length ? { requestBody: { required: true,
        content: { 'application/json': { schema: { type: 'object', properties: fields, required: Object.keys(fields), example: body } } } } } : {}),
      responses: { [op.status]: { description: 'Application response',
        content: { 'application/json': { schema: { type: 'object', properties: Object.fromEntries(Object.entries(op.outputs)
          .map(([key, output]) => [key, { type: 'string', description: output.title }])) } } } } },
    } };
  }
  return { openapi: '3.0.3', info: { title: 'Native evaluation slice', version: '1' }, paths };
}

function exec(binary, cwd) {
  return new Promise((resolve, reject) => {
    const subprocess = execFile(binary, ['compare', '--quiet'], {
      cwd, timeout: 20_000, maxBuffer: 512 * 1024,
      env: { PATH: process.env.PATH ?? '', HOME: cwd, NO_COLOR: '1' },
    }, (error) => {
      if (error && typeof error.code !== 'number') reject(new Error('The deterministic engine did not finish normally.'));
      else resolve(error?.code ?? 0);
    });
    subprocess.stdin?.end();
  });
}

export async function execute({ binary, work, application, trial, proposal, planted = false, authorize, spec = null }) {
  permittedCatalog(trial.catalog);
  const scenario = proposal ? compile(trial, proposal, authorize) : null;
  const directory = await mkdtemp(path.join(work, 'phase-'));
  const applications = [];
  const proxies = [];
  const records = { baseline: [], candidate: [] };
  let startupMs;
  try {
    const started = performance.now();
    const results = await Promise.allSettled(sides.map(async (role) => {
      const ownDirectory = path.join(directory, role);
      await mkdir(ownDirectory);
      const app = await application.start({ directory: ownDirectory, role });
      applications.push(app);
      const fault = planted && role === 'candidate' ? { ...trial.fault, operation: trial.target } : null;
      const p = await proxy(app, trial.catalog, records[role], fault, authorize);
      proxies.push(p);
      return [role, { url: p.url }];
    }));
    if (results.some((result) => result.status === 'rejected')) throw new Error('A native fixture could not start.');
    startupMs = Math.round(performance.now() - started);
    const environments = Object.fromEntries(results.map((result) => result.value));
    const filename = scenario ? 'workflow.json' : 'openapi.json';
    await writeFile(path.join(directory, filename), JSON.stringify(scenario ?? spec ?? openapi(trial.catalog)));
    await writeFile(path.join(directory, 'parity.yaml'), JSON.stringify({
      version: 1, environments, sources: [scenario ? { workflows: filename } : { openapi: filename }],
      execution: { concurrency: 1, mutating_concurrency: 1, nondeterminism_check: 'off', preflight: false },
      ...(scenario ? { identity: { discover: 0 } } : {}),
    }));
    const runStart = performance.now();
    const exit = await exec(binary, directory);
    let report;
    try {
      report = JSON.parse(await readFile(path.join(directory, '.parity', 'report.json'), 'utf8'));
    } catch {
      throw new Error(`Rust produced no report (exit ${exit}).`);
    }
    const engineMs = Math.round(performance.now() - runStart);
    return { records, report, exit, startupMs, engineMs, issues: proxies.map((p) => p.issues()) };
  } finally {
    await Promise.allSettled(proxies.map((p) => p.close()));
    await Promise.allSettled(applications.map((app) => app.close()));
    await rm(directory, { recursive: true, force: true });
  }
}
