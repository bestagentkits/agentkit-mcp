import type { ApiResult, ConsoleClient } from './api.js';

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
  | { kind: 'import'; id?: string }
  | { kind: 'toggle'; id: string; name: string; enabled: boolean }
  | { kind: 'remove'; id: string; name: string }
  | { kind: 'operation' | 'environment'; id: string; original?: Definition; remove?: boolean };

export function title(draft: Draft) {
  switch (draft.kind) {
    case 'create':
      return 'New collection';
    case 'import':
      return draft.id ? 'Import into collection' : 'Import collection';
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
  return {
    digest: view.digest,
    summary: JSON.stringify(
      {
        operations: view.operations.map((item) => {
          const { name, method, path, risk } = object(item) ?? {};
          return { name, method, path, risk };
        }),
        environments: view.environments.map((item) => {
          const { name, baseUrl } = object(item) ?? {};
          return { name, baseUrl };
        }),
        conflicts: view.conflicts,
        omissions: view.omissions,
      },
      null,
      2,
    ),
  };
}

/** Bind confirmation to the exact draft tested, including the gateway's document digest. */
export function requestFor(
  client: ConsoleClient,
  draft: Draft,
  data: FormData,
  digest?: string,
): (test: boolean) => Promise<ApiResult<unknown>> {
  const query = (test: boolean) => (test ? { dryRun: true } : {});
  const name = field(data, 'name');
  switch (draft.kind) {
    case 'create': {
      const environment = {
        name: field(data, 'environment'),
        baseUrl: field(data, 'baseUrl'),
        variables: pairs(data, 'variable'),
      };
      return (test) => client.post('POST /connections', {}, { kind: 'rest', name, environment }, query(test));
    }
    case 'import': {
      if (!digest) throw new Error('Preview the document first.');
      const body = { format: 'auto', document: field(data, 'document'), digest };
      return (test) =>
        draft.id
          ? client.post('POST /connections/{id}/import/apply', { id: draft.id }, body, query(test))
          : client.post('POST /connections/rest-import/apply', {}, { ...body, name }, query(test));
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
      if (original?.protocol || original?.graphql) throw new Error('Edit GraphQL documents with the management API.');
      const body = operation(data, original);
      return (test) =>
        original
          ? client.put('PUT /connections/{id}/operations/{name}', path, body, query(test))
          : client.post('POST /connections/{id}/operations', { id }, { operations: [body] }, query(test));
    }
    case 'environment': {
      const { original, id } = draft;
      const path = { id, envId: stringValue(original?.id) };
      if (draft.remove) return (test) => client.del('DELETE /connections/{id}/environments/{envId}', path, query(test));
      const body = {
        baseUrl: field(data, 'baseUrl'),
        variables: pairs(data, 'variable'),
        invoke: field(data, 'invoke'),
        active: data.has('active') ? true : undefined,
      };
      return (test) =>
        original
          ? client.patch('PATCH /connections/{id}/environments/{envId}', path, body, query(test))
          : client.post('POST /connections/{id}/environments', { id }, { ...body, name }, query(test));
    }
  }
}
