import { API_VAULT_LIMITS, DECLARED_RISKS, type OperationInput } from '../model.js';
import {
  bounded,
  cleanSchema,
  isCredentialHeader,
  isOwnedHeader,
  isSecret,
  jsonBytes,
  operationName,
  parameterSchema,
  RefResolver,
  tagsOf,
  uniqueName,
} from './shared.js';
import { isRecord } from './structured.js';
import {
  ImportError,
  type ImportedAuth,
  type ImportedCollection,
  type ImportedEnvironment,
  Omissions,
} from './types.js';

/**
 * OpenAPI 3.0 and 3.1 import (ADR 0035). Every path and method becomes an operation: its
 * `operationId` (or method and path) as the name, summary, description and tags, path, query and
 * header parameters with their schemas, and an `application/json` request body. Local `$ref`s are
 * inlined within the import bounds; a recursive schema accepts any value where it recurses. Each
 * server becomes an environment (server variables take their defaults). The first security scheme
 * maps to the credential's type and placement; no value is ever read. Everything else is listed in
 * `omissions`.
 */

const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'] as const;
const OTHER_METHODS = ['options', 'trace', 'connect'];
const JSON_MEDIA = /^application\/(?:[\w.+-]+\+)?json(?:\s*;.*)?$/i;

const pointer = (...parts: string[]) =>
  `#/${parts.map((part) => part.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`;

/** The environment name of a server: from its description, else `default`, `server_2`, ... */
function serverName(server: Record<string, unknown>, index: number, taken: Set<string>): string {
  const described =
    typeof server.description === 'string'
      ? server.description
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^[^a-z]+/, '')
          .slice(0, 32)
          .replace(/[-_]+$/, '')
      : '';
  const base = described !== '' ? described : index === 0 ? 'default' : `server_${index + 1}`;
  let name = base;
  for (let suffix = 2; taken.has(name); suffix++) name = `${base.slice(0, 29)}_${suffix}`;
  taken.add(name);
  return name;
}

function environments(doc: Record<string, unknown>, omissions: Omissions): ImportedEnvironment[] {
  const servers = Array.isArray(doc.servers) ? doc.servers.filter(isRecord) : [];
  const taken = new Set<string>();
  const out: ImportedEnvironment[] = [];
  servers.slice(0, API_VAULT_LIMITS.maxEnvironmentsPerConnection).forEach((server, index) => {
    const at = pointer('servers', String(index));
    if (typeof server.url !== 'string') return;
    let url = server.url;
    const variables = isRecord(server.variables) ? server.variables : {};
    url = url.replace(/\{([^{}]+)\}/g, (_match, name: string) => {
      const variable = variables[name];
      const fallback = isRecord(variable) && typeof variable.default === 'string' ? variable.default : '';
      return fallback;
    });
    const name = serverName(server, index, taken);
    if (!/^https?:\/\//i.test(url)) {
      omissions.add(
        'environment_needs_base_url',
        at,
        `${at} is a relative URL; give environment.baseUrl to import it as environment "${name}"`,
      );
      out.push({ name, variables: {} });
      return;
    }
    out.push({ name, baseUrl: url.replace(/\/+$/, ''), variables: {} });
  });
  if (servers.length > API_VAULT_LIMITS.maxEnvironmentsPerConnection) {
    omissions.add(
      'unsupported_option',
      '#/servers',
      `only the first ${API_VAULT_LIMITS.maxEnvironmentsPerConnection} servers become environments`,
    );
  }
  return out;
}

/** The first usable security scheme as the credential's type and placement. */
function auth(doc: Record<string, unknown>, resolver: RefResolver, omissions: Omissions): ImportedAuth | null {
  const components = isRecord(doc.components) ? doc.components : {};
  const schemes = isRecord(components.securitySchemes) ? components.securitySchemes : {};
  const required = Array.isArray(doc.security) ? doc.security.filter(isRecord) : [];
  // The schemes the document requires, in order, else every declared scheme.
  const names = required.length > 0 ? required.flatMap((entry) => Object.keys(entry)) : Object.keys(schemes);
  let chosen: ImportedAuth | null = null;
  for (const name of [...new Set(names)]) {
    const at = pointer('components', 'securitySchemes', name);
    const scheme = resolver.deref(schemes[name]);
    if (!isRecord(scheme)) continue;
    let mapped: ImportedAuth | null = null;
    if (scheme.type === 'http' && typeof scheme.scheme === 'string') {
      const kind = scheme.scheme.toLowerCase();
      if (kind === 'bearer') mapped = { type: 'bearer' };
      else if (kind === 'basic') mapped = { type: 'basic' };
    } else if (scheme.type === 'apiKey' && typeof scheme.name === 'string') {
      if (scheme.in === 'header') mapped = { type: 'api_key', in: 'header', name: scheme.name };
      else if (scheme.in === 'query') mapped = { type: 'api_key', in: 'query', name: scheme.name };
    } else if (scheme.type === 'oauth2' || scheme.type === 'openIdConnect') {
      // The flow is not run here; the access token it yields is a bearer credential.
      mapped = { type: 'bearer' };
      if (!chosen) {
        omissions.add(
          'unsupported_auth',
          at,
          `${at} is an OAuth flow, which the gateway does not run for REST connections; it was mapped to a bearer credential you supply`,
        );
      }
    }
    if (!mapped) {
      omissions.add('unsupported_auth', at, `${at} is a security scheme the gateway cannot send`);
      continue;
    }
    if (chosen) {
      omissions.add('additional_auth_ignored', at, `${at} was not mapped: only one credential per environment`);
      continue;
    }
    chosen = mapped;
  }
  return chosen;
}

interface RawParameter {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: unknown;
  content?: unknown;
}

function parameters(
  pathItem: Record<string, unknown>,
  operation: Record<string, unknown>,
  resolver: RefResolver,
): RawParameter[] {
  const merged = new Map<string, RawParameter>();
  for (const list of [pathItem.parameters, operation.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const parameter = resolver.deref(raw);
      if (!isRecord(parameter) || typeof parameter.name !== 'string' || typeof parameter.in !== 'string') continue;
      merged.set(`${parameter.in}:${parameter.name}`, parameter as unknown as RawParameter);
    }
  }
  return [...merged.values()];
}

function operation(
  method: (typeof METHODS)[number],
  path: string,
  pathItem: Record<string, unknown>,
  raw: Record<string, unknown>,
  resolver: RefResolver,
  omissions: Omissions,
  taken: Set<string>,
  credentialNames: Set<string>,
): OperationInput | null {
  const at = pointer('paths', path, method);
  if (!/^\/[A-Za-z0-9\-._~!$&'()*+,;=:@/{}]*$/.test(path)) {
    omissions.add(
      'invalid_operation',
      at,
      `${at} has a path the gateway cannot send (percent-encoded or unusual characters)`,
    );
    return null;
  }
  const base =
    typeof raw.operationId === 'string' && raw.operationId.trim() !== ''
      ? operationName(raw.operationId)
      : operationName(`${method}_${path}`);
  const name = uniqueName(base, taken);
  if (name !== base) omissions.add('duplicate_name', at, `${at} was renamed to "${name}": its name was taken`);

  const params: NonNullable<OperationInput['parameters']> = [];
  for (const [index, parameter] of parameters(pathItem, raw, resolver).entries()) {
    const where = `${at}/parameters/${index}`;
    if (parameter.in === 'cookie') {
      omissions.add('unsupported_parameter', where, `${where} (${parameter.name}) is a cookie, which is never sent`);
      continue;
    }
    if (parameter.in !== 'path' && parameter.in !== 'query' && parameter.in !== 'header') continue;
    if (parameter.in === 'header' && isCredentialHeader(parameter.name)) {
      credentialNames.add(parameter.name);
      omissions.add(
        'credential_parameter',
        where,
        `${where} (${parameter.name}) carries the credential; it is sent from the environment credential instead`,
      );
      continue;
    }
    if (parameter.in === 'query' && isSecret(parameter.name)) {
      credentialNames.add(parameter.name);
      omissions.add(
        'credential_parameter',
        where,
        `${where} (${parameter.name}) carries the credential; set the environment's credentialQuery instead`,
      );
      continue;
    }
    if (parameter.in === 'header' && isOwnedHeader(parameter.name)) {
      omissions.add('reserved_header', where, `${where} (${parameter.name}) is a header the gateway sets itself`);
      continue;
    }
    if (parameter.schema === undefined && parameter.content !== undefined) {
      omissions.add('unsupported_parameter', where, `${where} (${parameter.name}) is content-encoded`);
      if (parameter.in === 'path') return refuseOperation(at, omissions);
      continue;
    }
    const schema = parameterSchema(cleanSchema(parameter.schema ?? { type: 'string' }, resolver, omissions, where));
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const scalar = (type: unknown) => ['string', 'integer', 'number', 'boolean'].includes(type as string);
    const arrayOk =
      parameter.in === 'query' &&
      types.every((type) => scalar(type) || type === 'array') &&
      (!types.includes('array') ||
        (isRecord(schema.items) &&
          (Array.isArray(schema.items.type) ? schema.items.type : [schema.items.type]).every(scalar)));
    if (!(types.every(scalar) || arrayOk)) {
      omissions.add(
        'unsupported_parameter',
        where,
        `${where} (${parameter.name}) is not a scalar (or a list of scalars in a query)`,
      );
      if (parameter.in === 'path' || parameter.required) return refuseOperation(at, omissions);
      continue;
    }
    params.push({
      name: parameter.name,
      in: parameter.in,
      ...(parameter.required === true ? { required: true } : {}),
      ...(typeof parameter.description === 'string' ? { description: parameter.description.slice(0, 1000) } : {}),
      schema,
    });
  }

  let body: OperationInput['body'];
  const requestBody = resolver.deref(raw.requestBody);
  if (isRecord(requestBody) && isRecord(requestBody.content)) {
    const media = Object.keys(requestBody.content);
    const json = media.find((type) => JSON_MEDIA.test(type) || type === '*/*');
    if (method === 'get' || method === 'head') {
      omissions.add('non_json_body', `${at}/requestBody`, `${at}/requestBody is not sent on ${method.toUpperCase()}`);
    } else if (json === undefined) {
      omissions.add(
        'non_json_body',
        `${at}/requestBody`,
        `${at}/requestBody is ${media.join(', ') || 'empty'}; only JSON bodies are sent, so the body was dropped`,
      );
    } else {
      const content = requestBody.content[json];
      const where = `${at}/requestBody/content`;
      let schema = cleanSchema(isRecord(content) ? (content.schema ?? {}) : {}, resolver, omissions, where);
      if (jsonBytes(schema) > API_VAULT_LIMITS.maxSchemaBytes) {
        omissions.add(
          'schema_truncated',
          where,
          `${where} is larger than ${API_VAULT_LIMITS.maxSchemaBytes} bytes; the body accepts any object`,
        );
        schema = { type: 'object' };
      }
      body = {
        ...(requestBody.required === true ? { required: true } : {}),
        ...(typeof requestBody.description === 'string' ? { description: requestBody.description.slice(0, 1000) } : {}),
        schema,
      };
    }
  }

  const responses = isRecord(raw.responses) ? raw.responses : {};
  const success = Object.keys(responses).find((code) => /^2/.test(code));
  const response = success !== undefined ? resolver.deref(responses[success]) : undefined;
  const responseDescription =
    isRecord(response) && typeof response.description === 'string' ? response.description : '';

  for (const ignored of ['callbacks', 'links']) {
    if (raw[ignored] !== undefined)
      omissions.add('unsupported_option', `${at}/${ignored}`, `${at}/${ignored} is not imported`);
  }

  const upper = method.toUpperCase() as OperationInput['method'];
  // The gateway's own extensions, written by its OpenAPI export: carried back on a round trip.
  const declared = raw['x-agentkit-risk'];
  const risk = (DECLARED_RISKS as readonly unknown[]).includes(declared)
    ? (declared as OperationInput['risk'])
    : upper === 'GET' || upper === 'HEAD'
      ? 'read'
      : upper === 'DELETE'
        ? 'destructive'
        : 'write';
  const headers = fixedValues(raw['x-agentkit-headers'], `${at}/x-agentkit-headers`, omissions);
  const query = fixedValues(raw['x-agentkit-query'], `${at}/x-agentkit-query`, omissions);
  const timeout = raw['x-agentkit-timeout-ms'];
  const pagination = raw['x-agentkit-pagination'];
  const title = bounded(raw.summary, 200, omissions, `${at}/summary`);
  const description = bounded(raw.description, 4000, omissions, `${at}/description`);
  return {
    name,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    tags: tagsOf(Array.isArray(raw.tags) ? raw.tags : []),
    method: upper,
    path,
    parameters: params,
    ...(body ? { body } : {}),
    risk,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(Object.keys(query).length > 0 ? { query } : {}),
    ...(isRecord(pagination) ? { pagination } : {}),
    ...(typeof timeout === 'number' && Number.isInteger(timeout) ? { timeoutMs: timeout } : {}),
    ...(responseDescription !== '' ? { response: { description: responseDescription.slice(0, 1000) } } : {}),
  };
}

/** Fixed header or query values from an `x-agentkit-*` extension, without any that hold a secret. */
function fixedValues(raw: unknown, at: string, omissions: Omissions): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) return out;
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue;
    if (value === '[redacted]') {
      omissions.add('redacted_value', at, `${at}.${name} was redacted on export and is not imported`);
      continue;
    }
    if (isSecret(name, value)) {
      omissions.add('secret_dropped', at, `${at}.${name} names or holds a credential and was dropped`);
      continue;
    }
    out[name] = value;
  }
  return out;
}

function refuseOperation(at: string, omissions: Omissions): null {
  omissions.add('invalid_operation', at, `${at} was not imported: a required parameter cannot be sent`);
  return null;
}

/** Import an OpenAPI 3.0 or 3.1 document (already parsed and bounds-checked). */
export function importOpenApi(doc: unknown): ImportedCollection {
  if (!isRecord(doc) || typeof doc.openapi !== 'string' || !/^3\.[01]\./.test(doc.openapi)) {
    throw new ImportError(
      'invalid_import',
      'The document is not OpenAPI 3.0 or 3.1 (`openapi` must be 3.0.x or 3.1.x)',
    );
  }
  const omissions = new Omissions();
  const resolver = new RefResolver(doc);
  const paths = isRecord(doc.paths) ? doc.paths : {};
  const taken = new Set<string>();
  const credentialNames = new Set<string>();
  const operations: OperationInput[] = [];
  for (const [path, rawItem] of Object.entries(paths)) {
    const pathItem = resolver.deref(rawItem);
    if (!isRecord(pathItem)) continue;
    for (const other of OTHER_METHODS) {
      if (pathItem[other] !== undefined) {
        const at = pointer('paths', path, other);
        omissions.add('unsupported_method', at, `${at} uses ${other.toUpperCase()}, which the gateway never sends`);
      }
    }
    for (const method of METHODS) {
      const raw = pathItem[method];
      if (!isRecord(raw)) continue;
      if (operations.length >= API_VAULT_LIMITS.maxOperationsPerConnection) {
        throw new ImportError(
          'import_too_large',
          `The document holds more than ${API_VAULT_LIMITS.maxOperationsPerConnection} operations, the most a collection holds`,
        );
      }
      const imported = operation(method, path, pathItem, raw, resolver, omissions, taken, credentialNames);
      if (imported) operations.push(imported);
    }
  }
  if (doc.webhooks !== undefined) omissions.add('unsupported_option', '#/webhooks', '#/webhooks are not imported');
  const info = isRecord(doc.info) ? doc.info : {};
  return {
    format: 'openapi',
    ...(typeof info.title === 'string' ? { title: info.title.slice(0, 200) } : {}),
    operations,
    environments: environments(doc, omissions),
    auth: auth(doc, resolver, omissions),
    omissions: omissions.done(),
  };
}
