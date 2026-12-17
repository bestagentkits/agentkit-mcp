import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseImport } from '../../src/apivault/import/index.js';
import type { ImportedCollection } from '../../src/apivault/import/types.js';
import { prepareImport } from '../../src/apivault/import-plan.js';
import { API_PROTOCOLS } from '../../src/apivault/protocols/protocol-flags.js';
import { checkOperation } from '../../src/modules/gateway/rest-api-vault.js';
import { CANARY, canaryForms } from '../upstream/fake-rest.js';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const check = (input: Parameters<typeof checkOperation>[0], field: string) => {
  const result = checkOperation(input, field, API_PROTOCOLS);
  return 'error' in result ? { message: result.message } : result;
};
const prepare = (parsed: ImportedCollection, override = {}) => prepareImport(parsed, check, override);
const codes = (parsed: { omissions: { code: string }[] }) =>
  [...new Set(parsed.omissions.map((entry) => entry.code))].sort();
const expectNoCanary = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const form of canaryForms(CANARY)) expect(text).not.toContain(form);
};

describe('OpenAPI 3.0 (YAML)', () => {
  const parsed = parseImport('auto', fixture('petstore-3.0.yaml'));
  const prepared = prepare(parsed);

  it('imports every path and method it can send, with names, tags, risks and parameters', () => {
    expect(parsed.format).toBe('openapi');
    expect(prepared.operations.map((op) => [op.name, op.method, op.path, op.risk])).toEqual([
      ['list_pets', 'GET', '/pets', 'read'],
      ['create_pets', 'POST', '/pets', 'write'],
      ['show_pet_by_id', 'GET', '/pets/{petId}', 'read'],
      ['delete_pet', 'DELETE', '/pets/{petId}', 'destructive'],
      ['upload_photo', 'PUT', '/pets/{petId}/photo', 'write'],
    ]);
    const list = prepared.operations[0];
    expect(list?.tags).toEqual(['pets']);
    expect(list?.parameters.map((p) => [p.name, p.in])).toEqual([
      ['limit', 'query'],
      ['tags', 'query'],
    ]);
    // Examples are documentation (and may hold samples of secrets): never kept.
    expect(list?.parameters[0]?.schema).toEqual({ type: 'integer', format: 'int32', maximum: 100 });
    const show = prepared.operations[2];
    expect(show?.parameters.map((p) => p.name)).toEqual(['petId', 'X-Request-Id']);
    expect(show?.parameters[0]?.description).toBe('The id of the pet to retrieve');
  });

  it('inlines local refs, rewrites nullable and cuts recursion', () => {
    const create = prepared.operations[1];
    expect(create?.body?.required).toBe(true);
    const schema = create?.body?.schema as {
      required?: unknown;
      properties: { tag: { type: unknown }; owner: { properties: { pets: { items: unknown } } } };
    };
    expect(schema.required).toEqual(['name']);
    expect(schema.properties.tag.type).toEqual(['string', 'null']);
    expect(schema.properties.owner.properties.pets.items).toEqual({});
    expectNoCanary(prepared.operations);
  });

  it('maps servers to environments and the security scheme to a placement, never a value', () => {
    expect(prepared.environments).toEqual([
      {
        name: 'production',
        baseUrl: 'https://petstore.example.com/v1',
        variables: {},
        credentialQuery: null,
        needsCredential: true,
      },
      {
        name: 'sandbox',
        baseUrl: 'https://sandbox.petstore.example.com/v1',
        variables: {},
        credentialQuery: null,
        needsCredential: true,
      },
    ]);
    expect(prepared.auth).toEqual({ type: 'api_key', in: 'header', name: 'X-API-Key' });
  });

  it('lists what it left out', () => {
    expect(codes(prepared)).toEqual([
      'credential_parameter',
      'non_json_body',
      'recursive_schema',
      'unsupported_method',
      'unsupported_parameter',
    ]);
    expect(prepared.omissions.find((entry) => entry.code === 'non_json_body')?.at).toBe(
      '#/paths/~1pets~1{petId}~1photo/put/requestBody',
    );
  });
});

describe('OpenAPI 3.1 (JSON)', () => {
  const prepared = prepare(parseImport('openapi', fixture('petstore-3.1.json')));

  it('keeps 3.1 type lists, maps the first scheme and flags the rest', () => {
    expect(prepared.operations.map((op) => op.name)).toEqual(['get_pet', 'update_pet']);
    expect(prepared.operations[0]?.parameters[0]?.schema).toEqual({ type: 'integer' });
    const body = prepared.operations[1]?.body?.schema as { required?: unknown; properties: Record<string, unknown> };
    expect(body.properties.status).toEqual({ type: ['string', 'null'], enum: ['available', 'sold', null] });
    expect(prepared.auth).toEqual({ type: 'bearer' });
    expect(codes(prepared)).toEqual(['additional_auth_ignored', 'unsupported_option']);
  });
});

describe('Postman Collection v2.1', () => {
  const parsed = parseImport('auto', fixture('postman-collection.json'));
  const prepared = prepare(parsed);

  it('imports requests in folders as tagged operations with path, query and header definitions', () => {
    expect(parsed.format).toBe('postman');
    expect(prepared.operations.map((op) => [op.name, op.method, op.path, op.tags])).toEqual([
      ['list_invoices', 'GET', '/invoices', ['invoices']],
      ['get_invoice', 'GET', '/invoices/{invoiceId}', ['invoices']],
      ['create_invoice', 'POST', '/invoices', ['invoices']],
      ['upload_receipt', 'POST', '/receipts', []],
    ]);
    const list = prepared.operations[0];
    expect(list?.parameters.map((p) => p.name)).toEqual(['status']);
    expect(list?.headers).toEqual({ Accept: 'application/json', 'X-Tenant': '{{tenant}}' });
    expect(prepared.operations[1]?.parameters[0]).toMatchObject({
      name: 'invoiceId',
      in: 'path',
      description: 'The invoice id',
    });
    expect(prepared.operations[2]?.body?.schema).toEqual({
      type: 'object',
      properties: {
        customer: { type: 'string' },
        amount: { type: 'integer' },
        lines: {
          type: 'array',
          items: { type: 'object', properties: { sku: { type: 'string' }, qty: { type: 'integer' } } },
        },
        secret: { type: 'string' },
      },
    });
    expect(prepared.operations[3]?.body).toBeNull();
  });

  it('turns the base URL variable into the environment and drops every secret', () => {
    expect(prepared.environments).toEqual([
      {
        name: 'default',
        baseUrl: 'https://billing.example.com/api',
        variables: { tenant: 'acme' },
        credentialQuery: null,
        needsCredential: true,
      },
    ]);
    expect(prepared.auth).toEqual({ type: 'bearer' });
    expect(codes(prepared)).toEqual([
      'credential_parameter',
      'non_json_body',
      'script_ignored',
      'secret_dropped',
      'unsupported_auth',
    ]);
    expectNoCanary(prepared);
  });
});

describe('Postman environment', () => {
  it('becomes one environment without its secret or disabled values', () => {
    const prepared = prepare(parseImport('auto', fixture('postman-environment.json')));
    expect(prepared.operations).toEqual([]);
    expect(prepared.environments).toEqual([
      {
        name: 'staging',
        baseUrl: 'https://staging.billing.example.com/api',
        variables: { tenant: 'acme-staging' },
        credentialQuery: null,
        needsCredential: false,
      },
    ]);
    expect(codes(prepared)).toEqual(['secret_dropped']);
    expectNoCanary(prepared);
  });
});

describe('cURL', () => {
  const parsed = parseImport('auto', fixture('requests.curl'));
  const prepared = prepare(parsed);

  it('reads -X, -H, -d, -u, -G and --data-urlencode into operations', () => {
    expect(parsed.format).toBe('curl');
    expect(prepared.operations.map((op) => [op.name, op.method, op.path, op.parameters.map((p) => p.name)])).toEqual([
      ['get_v1_orders', 'GET', '/v1/orders', ['status', 'limit']],
      ['post_v1_orders', 'POST', '/v1/orders', []],
      ['get_v1_search', 'GET', '/v1/search', ['q']],
      ['post_v1_subscribe', 'POST', '/v1/subscribe', []],
    ]);
    expect(prepared.operations[0]?.headers).toEqual({ Accept: 'application/json' });
    expect(prepared.operations[1]?.body?.schema).toEqual({
      type: 'object',
      properties: {
        sku: { type: 'string' },
        quantity: { type: 'integer' },
        gift: { type: 'boolean' },
        note: { type: 'string' },
      },
    });
    expect(prepared.operations[3]?.body).toBeNull();
    expect(prepared.environments).toEqual([
      {
        name: 'default',
        baseUrl: 'https://api.shop.example.com',
        variables: {},
        credentialQuery: null,
        needsCredential: true,
      },
    ]);
    expect(prepared.auth).toEqual({ type: 'bearer' });
    expect(codes(prepared)).toEqual([
      'additional_auth_ignored',
      'credential_parameter',
      'different_origin',
      'non_json_body',
      'secret_dropped',
      'unsupported_option',
    ]);
    expectNoCanary(prepared);
  });

  it('reads shell quoting without running anything', () => {
    const prepared = prepare(
      parseImport('curl', `curl -H $'X-Note: a\\tb' "https://api.example.com/v1/items/{id}?q=$(rm -rf /)" -XDELETE`),
    );
    expect(prepared.operations[0]).toMatchObject({ method: 'DELETE', path: '/v1/items/{id}', risk: 'destructive' });
    expect(prepared.operations[0]?.parameters.map((p) => [p.name, p.in])).toEqual([
      ['id', 'path'],
      ['q', 'query'],
    ]);
  });
});

describe('dotenv', () => {
  const text = [
    '# Shop environment',
    'BASE_URL=https://api.shop.example.com/v1',
    'export tenant=acme',
    'REGION="eu-west"',
    `API_KEY=${CANARY}`,
    `SHOP_TOKEN='${CANARY}'`,
    'callback=https://hooks.example.com/x',
  ].join('\n');

  it('fills one environment, its base URL from BASE_URL, and drops secrets and unusable values', () => {
    const prepared = prepare(parseImport('auto', text), { name: 'prod' });
    expect(prepared.environments).toEqual([
      {
        name: 'prod',
        baseUrl: 'https://api.shop.example.com/v1',
        variables: { REGION: 'eu-west', tenant: 'acme' },
        credentialQuery: null,
        needsCredential: false,
      },
    ]);
    expect(codes(prepared)).toEqual(['invalid_variable', 'secret_dropped']);
    expectNoCanary(prepared);
  });
});

describe('hostile and oversized documents', () => {
  const timed = (run: () => unknown) => {
    const started = performance.now();
    let error: unknown;
    try {
      run();
    } catch (caught) {
      error = caught;
    }
    return { error: error as { code?: string } | undefined, ms: performance.now() - started };
  };

  it('refuses a remote $ref without fetching it', () => {
    const doc = {
      openapi: '3.1.0',
      info: {},
      paths: { '/a': { get: { parameters: [{ $ref: 'https://evil.test/p.json' }] } } },
    };
    expect(timed(() => parseImport('openapi', JSON.stringify(doc))).error?.code).toBe('unsupported_ref');
    expect(
      timed(() => parseImport('openapi', JSON.stringify({ ...doc, x: { $ref: 'other.yaml#/a' } }))).error?.code,
    ).toBe('unsupported_ref');
  });

  it('cuts a $ref cycle and refuses an exponential $ref fan-out fast', () => {
    const cycle = {
      openapi: '3.0.0',
      info: {},
      paths: {
        '/a': {
          post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } } } },
        },
      },
      components: { schemas: { A: { $ref: '#/components/schemas/B' }, B: { $ref: '#/components/schemas/A' } } },
    };
    const cut = parseImport('openapi', JSON.stringify(cycle));
    expect(cut.operations[0]?.body?.schema).toEqual({});
    expect(cut.omissions.map((entry) => entry.code)).toContain('recursive_schema');
    const schemas: Record<string, unknown> = { S0: { type: 'string' } };
    for (let i = 1; i <= 40; i++) {
      schemas[`S${i}`] = {
        type: 'object',
        properties: { a: { $ref: `#/components/schemas/S${i - 1}` }, b: { $ref: `#/components/schemas/S${i - 1}` } },
      };
    }
    const bomb = {
      openapi: '3.0.0',
      info: {},
      paths: {
        '/a': {
          post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/S40' } } } } },
        },
      },
      components: { schemas },
    };
    const result = timed(() => parseImport('openapi', JSON.stringify(bomb)));
    expect(result.error?.code).toBe('import_too_complex');
    expect(result.ms).toBeLessThan(2000);
  });

  it('refuses deep nesting, huge arrays and oversized documents before or while parsing', () => {
    const deep = `${'['.repeat(100_000)}${']'.repeat(100_000)}`;
    expect(timed(() => parseImport('auto', deep)).error?.code).toBe('import_too_complex');
    const huge = JSON.stringify({ openapi: '3.0.0', info: {}, paths: {}, x: new Array(20_000).fill(0) });
    expect(timed(() => parseImport('auto', huge)).error?.code).toBe('import_too_complex');
    const big = `openapi: 3.0.0\ninfo: {}\npaths: {}\nx: "${'a'.repeat(3 * 1024 * 1024)}"\n`;
    expect(timed(() => parseImport('auto', big)).error?.code).toBe('import_too_large');
    const yamlDeep = `${Array.from({ length: 200 }, (_, i) => `${' '.repeat(i)}a:`).join('\n')} 1\n`;
    expect(timed(() => parseImport('auto', `openapi: 3.0.0\nx:\n${yamlDeep.replace(/^/gm, ' ')}`)).error?.code).toBe(
      'import_too_complex',
    );
    const flowDeep = `openapi: 3.0.0\nx: ${'['.repeat(5000)}${']'.repeat(5000)}\n`;
    expect(timed(() => parseImport('auto', flowDeep)).error?.code).toBe('import_too_complex');
  });

  it('refuses YAML anchors, aliases, tags and several documents', () => {
    const laughs = 'openapi: 3.0.0\na: &a [x, x]\nb: &b [*a, *a]\n';
    expect(timed(() => parseImport('auto', laughs)).error?.code).toBe('invalid_import');
    expect(timed(() => parseImport('auto', 'openapi: !!str 3.0.0\n')).error?.code).toBe('invalid_import');
    expect(timed(() => parseImport('auto', 'openapi: 3.0.0\n---\nopenapi: 3.1.0\n')).error?.code).toBe(
      'invalid_import',
    );
    expect(timed(() => parseImport('auto', 'openapi: 3.0.0\nopenapi: 3.1.0\n')).error?.code).toBe('invalid_import');
  });

  it('never prototype-pollutes from a key', () => {
    const parsed = parseImport('auto', 'openapi: 3.0.0\ninfo: {}\npaths: {}\n__proto__:\n  polluted: true\n');
    expect(parsed.format).toBe('openapi');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses Swagger 2 and unknown shapes with a reason', () => {
    expect(timed(() => parseImport('auto', '{"swagger": "2.0"}')).error?.code).toBe('invalid_import');
    expect(timed(() => parseImport('auto', '{"hello": 1}')).error?.code).toBe('invalid_import');
  });
});
