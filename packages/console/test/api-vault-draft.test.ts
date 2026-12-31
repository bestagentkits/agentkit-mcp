import { describe, expect, it } from 'vitest';
import { createClient } from '../src/app/api.js';
import { addCredential, importReview, importSelection, importSource, requestFor } from '../src/app/api-vault-draft.js';

function recorder() {
  const calls: { url: string; method?: string | undefined; body: unknown }[] = [];
  const client = createClient({
    fetch: async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json({});
    },
  });
  return { client, calls };
}
function fields(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.append(key, value);
  return data;
}

describe('API Vault draft editor', () => {
  it('tests a REST template and sends exactly that template on confirmation, never the live endpoint', async () => {
    const { client, calls } = recorder();
    const data = fields({
      name: 'send_order',
      method: 'POST',
      risk: 'write',
      path: '/orders/{id}',
      param: 'id',
      location: 'path',
      required: 'yes',
      schema: '{"type":"integer"}',
      body: '{"type":"object"}',
      bodyRequired: 'on',
      headerKey: 'X-Region',
      headerValue: '{{region}}',
      queryKey: 'format',
      queryValue: 'json',
    });
    const send = requestFor(client, { kind: 'operation', id: 'c1' }, data);
    await send(true);
    data.set('path', '/unexpected');
    await send(false);
    const path = '/console/api/v1/connections/c1/operations';
    expect(calls[0]).toMatchObject({
      url: `${path}?dryRun=true`,
      method: 'POST',
      body: {
        operations: [
          {
            name: 'send_order',
            path: '/orders/{id}',
            method: 'POST',
            risk: 'write',
            headers: { 'X-Region': '{{region}}' },
            query: { format: 'json' },
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
            body: { required: true, schema: { type: 'object' } },
          },
        ],
      },
    });
    expect(calls[1]).toEqual({ ...calls[0], url: path });
  });
  it('keeps advanced metadata and refuses incompatible GraphQL or malformed body edits', async () => {
    const { client, calls } = recorder();
    const original = { name: 'list', pagination: { style: 'page' }, tags: ['recent'], timeoutMs: 3000, body: null };
    const data = fields({ name: 'list', path: '/recent', method: 'GET', risk: 'read' });
    const draft = { kind: 'operation', id: 'c1', original } as const;
    await requestFor(client, draft, data)(true);
    expect(calls[0]).toMatchObject({
      method: 'PUT',
      body: { pagination: original.pagination, tags: original.tags, timeoutMs: 3000 },
    });
    expect(() => requestFor(client, { ...draft, original: { ...original, protocol: 'graphql' } }, data)).toThrow(
      'GraphQL',
    );
    data.set('body', 'invalid');
    expect(() => requestFor(client, draft, data)).toThrow('JSON object');
    expect(calls).toHaveLength(1);
  });
  it('does not copy credential metadata or active flags into a patch', async () => {
    const { client, calls } = recorder();
    const draft = { kind: 'environment', id: 'c1', original: { id: 'e1', secretRef: 'slot', active: true } } as const;
    await requestFor(
      client,
      draft,
      fields({ baseUrl: 'https://api.example.com', invoke: 'deny', variableKey: 'region', variableValue: 'us' }),
    )(true);
    expect(calls[0]).toEqual({
      url: '/console/api/v1/connections/c1/environments/e1?dryRun=true',
      method: 'PATCH',
      body: { baseUrl: 'https://api.example.com', invoke: 'deny', variables: { region: 'us' } },
    });
  });
  it('requires an import digest and summarizes only review fields', async () => {
    const { client, calls } = recorder();
    const data = fields({ from: 'paste', document: 'curl https://api.example.com', name: 'orders' });
    const digest = 'a'.repeat(64);
    const review = importReview({
      digest,
      environments: [],
      operations: [{ name: 'orders', headers: { 'X-Test': 'private' } }],
    });
    expect(JSON.stringify(review)).not.toContain('private');
    expect(importReview({ digest: 'bad', environments: [], operations: [] })).toBeNull();
    expect(() => requestFor(client, { kind: 'create' }, data)).toThrow('Preview');
    await requestFor(client, { kind: 'create' }, data, review?.digest)(false);
    expect(calls[0]).toMatchObject({
      url: '/console/api/v1/connections/rest-import/apply',
      body: { digest, name: 'orders', document: 'curl https://api.example.com' },
    });
  });

  it('imports a URL through the management proxy and carries the exact reviewed selection into the apply', async () => {
    const { client, calls } = recorder();
    const openapiUrl = 'https://docs.example.com/openapi.json';
    const baseUrl = 'https://api.example.com/v1';
    const data = fields({ openapiUrl, baseUrl, environment: 'staging' });
    const source = { openapiUrl, environment: { name: 'staging', baseUrl } };
    expect(importSource(data)).toEqual(source);
    const digest = 'b'.repeat(64);
    const review = importReview({
      digest,
      environments: [{ name: 'staging', baseUrl }],
      operations: [{ name: 'list', method: 'GET', path: '/orders' }, { name: 'delete' }],
      conflicts: [
        { kind: 'operation', name: 'list' },
        { kind: 'environment', name: 'staging' },
      ],
      omissions: [{ message: 'Unsupported method' }],
    });
    if (!review) throw new Error('missing preview');
    expect(review.omissions).toEqual(['Unsupported method']);
    const selection = importSelection(review, fields({ operations: 'list' }));
    const send = requestFor(client, { kind: 'import', id: 'c1' }, data, digest, selection);
    await send(true);
    data.set('openapiUrl', 'https://another.example.com/changed');
    await send(false);
    const url = '/console/api/v1/connections/c1/import/apply';
    expect(calls[0]).toEqual({
      url: `${url}?dryRun=true`,
      method: 'POST',
      body: {
        ...source,
        digest,
        include: { operations: ['list'], environments: [] },
        conflicts: { operations: { list: { strategy: 'replace' } }, environments: {} },
      },
    });
    expect(calls[1]).toEqual({ ...calls[0], url });
  });

  it('activates only the named environment and duplicates settings without a credential or elevated policy', async () => {
    const { client, calls } = recorder();
    const original = {
      id: 'e1',
      name: 'dev',
      active: true,
      invoke: 'allow',
      secretRef: 'environment:e1',
      credentialQuery: 'key',
    };
    const data = fields({
      name: 'staging',
      baseUrl: 'https://api.example.com',
      invoke: 'inherit',
      variableKey: 'region',
      variableValue: 'ca',
      credentialQuery: 'key',
    });
    await requestFor(client, { kind: 'activate', id: 'c1', original }, data)(true);
    await requestFor(client, { kind: 'duplicate', id: 'c1', original }, data)(false);
    expect(calls[0]).toEqual({
      method: 'PATCH',
      url: '/console/api/v1/connections/c1/environments/e1?dryRun=true',
      body: { active: true },
    });
    expect(calls[1]).toEqual({
      method: 'POST',
      url: '/console/api/v1/connections/c1/environments',
      body: {
        name: 'staging',
        invoke: 'inherit',
        baseUrl: 'https://api.example.com',
        variables: { region: 'ca' },
        credentialQuery: 'key',
      },
    });
    data.set('credentialQuery', '');
    data.set('invoke', 'allow');
    await requestFor(client, { kind: 'environment', id: 'c1', original }, data)(false);
    expect(calls[2]?.body).toEqual({
      baseUrl: 'https://api.example.com',
      variables: { region: 'ca' },
      credentialQuery: null,
    });
  });

  it('adds an API from its base URL alone, sealing an optional key the way it was named', async () => {
    const { client, calls } = recorder();
    const key = ['synthetic', 'key'].join('-');
    const data = fields({ from: 'base', name: 'orders', baseUrl: 'https://api.example.com/v1', apiKey: key });
    await requestFor(client, { kind: 'create' }, data)(false);
    expect(calls[0]).toEqual({
      url: '/console/api/v1/connections',
      method: 'POST',
      body: {
        kind: 'rest',
        name: 'orders',
        environment: { name: 'default', baseUrl: 'https://api.example.com/v1', variables: {} },
        credential: { type: 'bearer', token: key },
      },
    });
    data.set('apiKey', '');
    await requestFor(client, { kind: 'create' }, data)(false);
    expect(calls[1]?.body).not.toHaveProperty('credential');
  });

  it('sends a key the way the person named, else the way the document says, else as Bearer', () => {
    const key = ['synthetic', 'key'].join('-');
    const made = (values: Record<string, string>, auth: Parameters<typeof addCredential>[1]) =>
      addCredential(fields({ apiKey: key, ...values }), auth);
    const header = { type: 'api_key', in: 'header', name: 'X_Api_Key' };
    expect(made({}, header)).toEqual({ credential: { type: 'api_key', headers: { X_Api_Key: key } } });
    expect(made({ keyHeader: 'X-Token' }, header)).toEqual({
      credential: { type: 'api_key', headers: { 'X-Token': key } },
    });
    expect(made({}, { type: 'api_key', in: 'query', name: 'api_key' })).toEqual({
      credential: { type: 'api_key', headers: { 'X-API-Key': key } },
    });
    expect(made({}, { type: 'basic', in: '', name: '' })).toEqual({ problem: expect.stringMatching(/username/) });
    expect(made({ apiUser: 'reader' }, { type: 'basic', in: '', name: '' })).toEqual({
      credential: { type: 'basic', username: 'reader', password: key },
    });
    expect(made({ apiKey: `Bearer ${key}` }, null)).toEqual({ credential: { type: 'bearer', token: key } });
    expect(made({ apiKey: '  ' }, null)).toBeNull();
  });

  it('keeps the key out of what reads a document', () => {
    const data = fields({ from: 'url', openapiUrl: 'https://docs.example.com/openapi.json', apiKey: 'synthetic' });
    expect(JSON.stringify(importSource(data))).not.toContain('synthetic');
  });
});
