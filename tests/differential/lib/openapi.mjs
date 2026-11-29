// The OpenAPI description of a definition: what the application would publish about itself.
import { addresses, operations } from './generate.mjs';
import { identifierSchema, timeSchema } from './values.mjs';

function memberSchema(def, member, resource) {
  const own = identifierSchema(resource.idForm);
  switch (member.role) {
    case 'identifier': return own;
    case 'plain': return member.name === 'name' ? { type: 'string' } : member.name === 'count' ? { type: 'integer' } : { type: 'boolean' };
    case 'second_id': return { type: 'string', nullable: true };
    case 'self': return member.variant === 'member' ? own : { type: 'string' };
    case 'reference': {
      const target = identifierSchema(def.resources.find((r) => r.name === member.to).idForm);
      if (member.carrier === 'member') return target;
      if (member.carrier === 'object') return { type: 'object', properties: { id: target, name: { type: 'string', nullable: true } } };
      return { type: 'string' };
    }
    case 'time': return timeSchema(member.form);
    case 'secret': return member.variant === 'nested-object' ? { type: 'object', properties: { value: { type: 'string' }, kind: { type: 'string' } } } : { type: 'string', nullable: true };
    case 'installation': return member.variant === 'path' ? { type: 'string' } : { type: 'integer' };
    case 'random': return { type: 'string', enum: member.values };
    default: throw new Error(`no member role ${member.role}`);
  }
}

const rowSchema = (def, resource) => ({ type: 'object', required: resource.members.map((m) => m.name), properties: Object.fromEntries(resource.members.map((m) => [m.name, memberSchema(def, m, resource)])) });

function listSchema(resource, row) {
  const many = { type: 'array', items: row };
  switch (resource.envelope) {
    case 'array': return many;
    case 'wrapper': return { type: 'object', properties: { data: many } };
    case 'wrapper2': return { type: 'object', properties: { [resource.name]: many, pinned: many } };
    case 'paginated': return { type: 'object', properties: { items: many, total: { type: 'integer' }, page: { type: 'integer' }, per_page: { type: 'integer' }, next: { type: 'string', nullable: true } } };
    case 'keyed': return { type: 'object', additionalProperties: row };
    default: throw new Error(`no envelope ${resource.envelope}`);
  }
}

/** What a create accepts. */
export function createSchema(def, resource) {
  const properties = { name: { type: 'string' }, count: { type: 'integer' }, active: { type: 'boolean' } };
  if (resource.idForm === 'email') properties.email = { type: 'string', format: 'email' };
  if (resource.ref) properties[resource.ref.input] = identifierSchema(def.resources.find((r) => r.name === resource.ref.to).idForm);
  return { type: 'object', required: ['name'], properties };
}

export function openapiDocument(def) {
  const json = (schema) => ({ 'application/json': { schema } });
  const schemes = {
    none: {},
    bearer: { bearerAuth: { type: 'http', scheme: 'bearer' } },
    'header-key': { apiKey: { type: 'apiKey', in: 'header', name: def.auth.names.header } },
    'query-key': { apiKey: { type: 'apiKey', in: 'query', name: def.auth.names.query } },
    basic: { basicAuth: { type: 'http', scheme: 'basic' } },
    cookie: { cookieAuth: { type: 'apiKey', in: 'cookie', name: def.auth.names.cookie } },
    'two-part': { apiKey: { type: 'apiKey', in: 'header', name: def.auth.names.header }, bearerAuth: { type: 'http', scheme: 'bearer' } },
  }[def.auth.kind];
  const requirement = [Object.fromEntries(Object.keys(schemes).map((name) => [name, []]))];
  const everything = def.auth.kind !== 'none' && def.auth.protected === 'all';
  const doc = { openapi: '3.0.3', info: { title: 'Generated API', version: '1.0.0' }, paths: {}, components: { schemas: {}, securitySchemes: schemes } };
  if (everything) doc.security = requirement;
  const error = { description: 'error', content: json({ type: 'object', properties: { error: { type: 'string' } } }) };
  for (const resource of def.resources) doc.components.schemas[resource.kind] = rowSchema(def, resource);

  for (const op of operations(def)) {
    const resource = def.resources.find((r) => r.name === op.resource);
    const row = resource ? { $ref: `#/components/schemas/${resource.kind}` } : null;
    const item = (doc.paths[op.template] ??= {});
    const names = [...op.template.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    const parameters = names.map((name) => {
      const of = def.resources.find((r) => `${r.kind}Id` === name);
      return { name, in: 'path', required: true, schema: identifierSchema(of.idForm) };
    });
    const operation = { operationId: `${op.kind}_${op.template.replace(/[^a-z0-9]+/gi, '_')}`.replace(/_+$/, ''), responses: {} };
    if (parameters.length) operation.parameters = parameters;
    if (!everything && op.protected) operation.security = requirement;
    const absent = def.absent.startsWith('404') ? { 404: error } : {};
    switch (op.kind) {
      case 'list': operation.responses = { 200: { description: 'the list', content: json(listSchema(resource, row)) } }; break;
      case 'item': operation.responses = { 200: { description: 'one', content: json(row) }, ...absent }; break;
      case 'create': {
        operation.requestBody = { required: true, content: json(createSchema(def, resource)) };
        const { echo, status } = resource.create;
        const own = identifierSchema(resource.idForm);
        const answered = {
          row, wrapped: { type: 'object', properties: { data: row } }, 'id-only': { type: 'object', properties: { [resource.key]: own } },
          'kind-named': { type: 'object', properties: { [`${resource.kind}_id`]: own, status: { type: 'string' } } }, link: { type: 'object', properties: { href: { type: 'string' } } },
        }[echo];
        operation.responses = echo === 'location'
          ? { 201: { description: 'created', headers: { Location: { schema: { type: 'string' } } } }, 422: error }
          : { [status]: { description: 'created', content: json(answered) }, 422: error };
        break;
      }
      case 'put': case 'patch': {
        const body = createSchema(def, resource);
        operation.requestBody = { required: true, content: json(op.kind === 'patch' ? { ...body, required: [] } : body) };
        operation.responses = { 200: { description: 'updated', content: json(row) }, ...absent, 422: error };
        break;
      }
      case 'delete': operation.responses = { 204: { description: 'deleted' }, ...absent }; break;
      case 'action': operation.responses = { 200: { description: 'done', content: json(row) }, ...absent }; break;
      case 'summary': operation.responses = { 200: { description: 'summary', content: json({ type: 'object', properties: { total: { type: 'integer' }, [`newest_${resource.kind}`]: { type: 'object', nullable: true, properties: { id: identifierSchema(resource.idForm) } } } }) } }; break;
      case 'restricted': operation.responses = { 200: { description: 'for administrators', content: json({ type: 'object', properties: { entries: { type: 'array', items: { type: 'object' } } } }) }, 401: error, 403: error }; break;
      default: throw new Error(`no operation kind ${op.kind}`);
    }
    item[op.method.toLowerCase()] = operation;
  }
  return doc;
}

/** The list address of a resource with its parent filled in, for the sources. */
export const listAddress = (def, resource, parentId) => addresses(def, resource).list.replace(/\{[^}]+\}/, encodeURIComponent(String(parentId)));
