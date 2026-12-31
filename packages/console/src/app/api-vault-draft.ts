import type { ApiResult, ConsoleClient } from './api.js';
import { typedCredentialBody } from './credential-requests.js';

export type Definition = Record<string, unknown>;
export const object = (raw: unknown): Definition | null =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Definition) : null;
export const stringValue = (raw: unknown) => (typeof raw === 'string' ? raw : '');

/** Never copy a whole gateway answer into an update. In particular environment slots stay private. */
export function definition(page: unknown, field: 'id' | 'name', key: string) {
  const items = object(page)?.items;
  if (!Array.isArray(items)) return null;
  return object(items.find((item) => object(item)?.[field] === key));
}

export type Draft =
  | { kind: 'create' }
  | { kind: 'import'; id: string; name?: string }
  | { kind: 'activate'; id: string; original: Definition }
  | { kind: 'duplicate'; id: string; original: Definition }
  | { kind: 'toggle'; id: string; name: string; enabled: boolean }
  | { kind: 'remove'; id: string; name: string }
  | { kind: 'operation' | 'environment'; id: string; original?: Definition; remove?: boolean };

export function title(draft: Draft) {
  switch (draft.kind) {
    case 'create':
      return 'Add an API';
    case 'import':
      return `Import into ${draft.name ?? 'collection'}`;
    case 'activate':
      return `Activate ${stringValue(draft.original.name)}`;
    case 'duplicate':
      return `Duplicate ${stringValue(draft.original.name)}`;
    case 'toggle':
      return `${draft.enabled ? 'Disable' : 'Enable'} ${draft.name}`;
    case 'remove':
      return `Delete collection ${draft.name}`;
    default:
      return draft.original
        ? `${draft.remove ? 'Delete' : 'Edit'} ${draft.kind} ${stringValue(draft.original.name)}`
        : draft.kind === 'operation'
          ? 'New endpoint'
          : 'New environment';
  }
}

const field = (data: FormData, key: string) => stringValue(data.get(key)).trim();

function schema(text: string) {
  try {
    const value = object(JSON.parse(text));
    if (value) return value;
  } catch {
    // JSON parser diagnostics may include input values.
  }
  throw new Error('Use a JSON object for each schema.');
}

function pairs(data: FormData, key: string) {
  const values = data.getAll(`${key}Value`);
  const map = new Map<string, string>();
  for (const [i, raw] of data.getAll(`${key}Key`).entries()) {
    const name = stringValue(raw).trim();
    if (!name || map.has(name)) throw new Error('Each key must have a unique name.');
    map.set(name, stringValue(values[i]));
  }
  return Object.fromEntries(map);
}

function operation(data: FormData, base?: Definition) {
  const parameters = data.getAll('param').map((entry, i) => {
    const type = stringValue(data.getAll('schema')[i]).trim();
    const description = stringValue(data.getAll('paramDescription')[i]);
    return {
      name: stringValue(entry).trim(),
      in: stringValue(data.getAll('location')[i]),
      required: data.getAll('required')[i] === 'yes',
      description: description || undefined,
      schema: type ? schema(type) : undefined,
    };
  });
  const body = field(data, 'body');
  return {
    name: field(data, 'name'),
    method: field(data, 'method'),
    path: field(data, 'path'),
    risk: field(data, 'risk'),
    title: field(data, 'title') || undefined,
    description: field(data, 'description') || undefined,
    parameters,
    headers: pairs(data, 'header'),
    query: pairs(data, 'query'),
    body: body
      ? { schema: schema(body), required: data.has('bodyRequired'), description: object(base?.body)?.description }
      : undefined,
    tags: base?.tags,
    pagination: base?.pagination ?? undefined,
    response: base?.response ?? undefined,
    timeoutMs: base?.timeoutMs ?? undefined,
  };
}

export function importSource(data: FormData) {
  const name = field(data, 'environment');
  const baseUrl = field(data, 'baseUrl');
  const environment = name || baseUrl ? { name: name || undefined, baseUrl: baseUrl || undefined } : undefined;
  const openapiUrl = field(data, 'openapiUrl');
  return openapiUrl ? { openapiUrl, environment } : { format: 'auto', document: field(data, 'document'), environment };
}

/** A new API read from a document; `base` starts from its address alone. */
export const fromSpec = (data: FormData) => !['', 'base'].includes(field(data, 'from'));

/** How a spec says it signs requests. */
export interface SpecAuth {
  type: string;
  in: string;
  name: string;
}

/**
 * The one credential a new API's key makes, sent the way the person named (a header or query
 * parameter), else the way the spec says, else as a Bearer token. Null when no key was typed.
 */
export function addCredential(
  data: FormData,
  auth: SpecAuth | null,
): { credential: Record<string, unknown> } | { problem: string } | null {
  const typed = stringValue(data.get('apiKey'));
  if (!typed.trim()) return null;
  const built = (result: ReturnType<typeof typedCredentialBody>) =>
    'problem' in result ? result : { credential: result.body.credential };
  if (auth?.type === 'basic') {
    return built(typedCredentialBody('basic', typed, { username: field(data, 'apiUser') }));
  }
  const key = typed.trim().replace(/^Bearer\s+/i, '');
  const header = field(data, 'keyHeader');
  // With a query parameter the gateway sends the key there, so the header's name is only a holder.
  if (field(data, 'credentialQuery') || auth?.in === 'query') {
    return built(typedCredentialBody('api_key', key, { header: 'X-API-Key' }));
  }
  if (header && header.toLowerCase() !== 'authorization') {
    return built(typedCredentialBody('api_key', key, { header }));
  }
  if (!header && auth?.type === 'api_key' && auth.name && auth.name.toLowerCase() !== 'authorization') {
    // The spec's header may hold characters a typed name may not; the gateway checks it.
    if (/\s/.test(key)) return { problem: 'A credential value cannot contain spaces or line breaks.' };
    return { credential: { type: 'api_key', headers: { [auth.name]: key } } };
  }
  return built(typedCredentialBody('bearer', key));
}

export interface ImportSelection {
  include: { operations: string[]; environments: string[] };
  conflicts?: {
    operations: Record<string, { strategy: 'replace' }>;
    environments: Record<string, { strategy: 'replace' }>;
  };
}

export function importReview(raw: unknown) {
  const view = object(raw);
  if (
    !view ||
    typeof view.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(view.digest) ||
    !Array.isArray(view.operations) ||
    !Array.isArray(view.environments)
  )
    return null;
  const conflicts = new Set(
    (Array.isArray(view.conflicts) ? view.conflicts : []).map((entry) => {
      const conflict = object(entry);
      return `${stringValue(conflict?.kind)}:${stringValue(conflict?.name)}`;
    }),
  );
  const items = (list: unknown[], kind: 'operation' | 'environment') =>
    list.map((item) => {
      const row = object(item);
      const name = stringValue(row?.name);
      const detail =
        kind === 'operation'
          ? [row?.method, row?.path, row?.risk].map(stringValue).join(' ')
          : stringValue(row?.baseUrl) || 'No base URL';
      return { name, detail, conflict: conflicts.has(`${kind}:${name}`) };
    });
  const operations = items(view.operations, 'operation');
  const environments = items(view.environments, 'environment');
  if ([...operations, ...environments].some((item) => !item.name)) return null;
  const omissions = (Array.isArray(view.omissions) ? view.omissions : [])
    .map((item) => stringValue(object(item)?.message))
    .filter(Boolean);
  const auth = object(view.auth);
  return {
    digest: view.digest,
    title: stringValue(view.title),
    baseUrl: stringValue(object(view.environments[0])?.baseUrl),
    operations,
    environments,
    omissions,
    auth: stringValue(auth?.type),
    signsWith: auth ? { type: stringValue(auth.type), in: stringValue(auth.in), name: stringValue(auth.name) } : null,
    summary: `${operations.length} operation${operations.length === 1 ? '' : 's'} and ${environments.length} environment${environments.length === 1 ? '' : 's'}`,
  };
}

export type ImportReview = NonNullable<ReturnType<typeof importReview>>;

/** A conflict requires explicit selection. Entries left unchecked keep their stored definitions. */
export function importSelection(review: ImportReview, data: FormData): ImportSelection {
  const selected = (group: 'operations' | 'environments') => {
    const names = new Set(data.getAll(group));
    return review[group].filter((item) => names.has(item.name));
  };
  const operations = selected('operations');
  const environments = selected('environments');
  const replacements = (rows: typeof operations) =>
    Object.fromEntries(
      rows.filter((item) => item.conflict).map(({ name }) => [name, { strategy: 'replace' as const }]),
    );
  const result: ImportSelection = {
    include: { operations: operations.map((item) => item.name), environments: environments.map((item) => item.name) },
  };
  if ([...operations, ...environments].some((item) => item.conflict)) {
    result.conflicts = { operations: replacements(operations), environments: replacements(environments) };
  }
  return result;
}

/** Bind confirmation to the exact draft tested, including the gateway's document digest. */
export function requestFor(
  client: ConsoleClient,
  draft: Draft,
  data: FormData,
  digest?: string,
  selection?: ImportSelection,
): (test: boolean) => Promise<ApiResult<unknown>> {
  const query = (test: boolean) => (test ? { dryRun: true } : {});
  const name = field(data, 'name');
  switch (draft.kind) {
    case 'create': {
      if (fromSpec(data)) {
        if (!digest) throw new Error('Preview the document first.');
        const body = { ...importSource(data), digest, ...selection, name };
        return (test) => client.post('POST /connections/rest-import/apply', {}, body, query(test));
      }
      const environment = {
        name: field(data, 'environment') || 'default',
        baseUrl: field(data, 'baseUrl'),
        variables: pairs(data, 'variable'),
        credentialQuery: field(data, 'credentialQuery') || undefined,
      };
      const signed = addCredential(data, null);
      if (signed && 'problem' in signed) throw new Error(signed.problem);
      const body = { kind: 'rest' as const, name, environment, ...signed };
      return (test) => client.post('POST /connections', {}, body, query(test));
    }
    case 'import': {
      if (!digest) throw new Error('Preview the document first.');
      const body = { ...importSource(data), digest, ...selection };
      return (test) => client.post('POST /connections/{id}/import/apply', { id: draft.id }, body, query(test));
    }
    case 'toggle':
      return (test) =>
        client.patch('PATCH /connections/{id}', { id: draft.id }, { enabled: !draft.enabled }, query(test));
    case 'remove':
      return (test) => client.del('DELETE /connections/{id}', { id: draft.id }, query(test));
    case 'operation': {
      const { original, id } = draft;
      const path = { id, name: stringValue(original?.name) };
      if (draft.remove) return (test) => client.del('DELETE /connections/{id}/operations/{name}', path, query(test));
      if (original?.protocol || original?.graphql)
        throw new Error('This GraphQL operation cannot be edited here. Ask your AI app to change it.');
      const body = operation(data, original);
      return (test) =>
        original
          ? client.put('PUT /connections/{id}/operations/{name}', path, body, query(test))
          : client.post('POST /connections/{id}/operations', { id }, { operations: [body] }, query(test));
    }
    case 'activate':
      return (test) =>
        client.patch(
          'PATCH /connections/{id}/environments/{envId}',
          { id: draft.id, envId: stringValue(draft.original.id) },
          { active: true },
          query(test),
        );
    case 'duplicate':
    case 'environment': {
      const { id } = draft;
      const original = draft.kind === 'duplicate' ? undefined : draft.original;
      const path = { id, envId: stringValue(original?.id) };
      if (draft.kind === 'environment' && draft.remove)
        return (test) => client.del('DELETE /connections/{id}/environments/{envId}', path, query(test));
      const placement = field(data, 'credentialQuery') || null;
      const invoke = field(data, 'invoke');
      const body = {
        baseUrl: field(data, 'baseUrl'),
        variables: pairs(data, 'variable'),
        credentialQuery: placement === (original?.credentialQuery ?? null) ? undefined : placement,
        invoke: invoke === 'allow' || invoke === original?.invoke ? undefined : invoke,
        active: data.has('active') ? true : undefined,
      };
      return (test) =>
        original
          ? client.patch('PATCH /connections/{id}/environments/{envId}', path, body, query(test))
          : client.post('POST /connections/{id}/environments', { id }, { ...body, name }, query(test));
    }
  }
}
