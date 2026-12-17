import { describe, expect, it } from 'vitest';
import { absorbSetCookies, cookieHeader, seedJar } from '../../../src/apivault/protocols/cookie-jar.js';
import {
  parseProtocolCredential,
  protocolShape,
  storableProtocol,
} from '../../../src/apivault/protocols/credential.js';
import {
  checkVariablesSchema,
  classifyGraphql,
  documentHash,
  graphqlBody,
  parseGraphqlDocument,
  variablesSchema,
} from '../../../src/apivault/protocols/graphql.js';
import { receiverConfig, verifyDelivery } from '../../../src/apivault/protocols/webhook-receivers.js';

const classify = (document: string, name?: string) => classifyGraphql(parseGraphqlDocument(document), name);

describe('GraphQL classification', () => {
  it('reads a shorthand query, aliases, fragments and directives as a query', () => {
    const result = classify(
      'query Q($id: ID!) { a: user(id: $id) @include(if: true) { ...F ... on User { id } } } fragment F on User { name }',
    );
    expect(result.selected.type).toBe('query');
    expect(result.writes).toBe(false);
    expect(result.introspection).toBe(false);
    expect(classify('{ ok }').selected.type).toBe('query');
  });

  it('finds a mutation anywhere in the document and needs operationName for several operations', () => {
    expect(classify('query A { a } mutation B { b }', 'A').writes).toBe(true);
    expect(classify('query A { a } mutation B { b }', 'B').selected.type).toBe('mutation');
    expect(() => classify('query A { a } mutation B { b }')).toThrow(/operationName/);
    expect(() => classify('query A { a }', 'Missing')).toThrow();
  });

  it('finds introspection, also behind a fragment or alias', () => {
    expect(classify('{ __schema { types { name } } }').introspection).toBe(true);
    expect(classify('{ t: __type(name: "User") { name } }').introspection).toBe(true);
    expect(classify('{ ...F } fragment F on Query { __schema { queryType { name } } }').introspection).toBe(true);
    // __typename is ordinary metadata, not introspection.
    expect(classify('{ user { __typename } }').introspection).toBe(false);
  });

  it('refuses malformed and oversized documents', () => {
    for (const source of ['{', 'query { a ', 'mutation', '{ a(b: ) }', 'fragment F on X { a }', '']) {
      expect(() => parseGraphqlDocument(source)).toThrow();
    }
    expect(() => parseGraphqlDocument(`{ ${'a { '.repeat(40)}${'}'.repeat(41)}`)).toThrow();
    expect(() => parseGraphqlDocument(`{ ${'a '.repeat(10_000)}}`)).toThrow();
  });

  it('derives a variables schema and checks a declared one against the document', () => {
    const op = classify('mutation Add($n: Int!, $tags: [String], $note: String) { add(n: $n) }').selected;
    const schema = variablesSchema(op);
    expect(schema).toMatchObject({ type: 'object', required: ['n'] });
    expect(checkVariablesSchema(schema, op)).toBeNull();
    expect(checkVariablesSchema({ type: 'object', properties: { other: { type: 'string' } } }, op)).not.toBeNull();
  });

  it('builds the request body, with only the hash for a persisted document', async () => {
    const spec = { document: 'query P { ok }', persisted: true, introspection: false, variables: {} };
    const hash = await documentHash(spec.document);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const persisted = JSON.parse(graphqlBody(spec, { a: 1 }, hash));
    expect(persisted).toEqual({
      variables: { a: 1 },
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    const plain = JSON.parse(graphqlBody({ ...spec, persisted: false }, undefined, null));
    expect(plain.query).toBe('query P { ok }');
  });
});

describe('cookie jar', () => {
  const url = new URL('https://api.test/v1/me');
  it('keeps cookies to their origin, path and Secure flag, and drops a foreign Domain', () => {
    const jar = seedJar(url.origin, { sid: 'seed' });
    const next = absorbSetCookies(
      jar,
      ['sid=new; Path=/v1; Secure', 'admin=x; Path=/admin', 'wide=y; Domain=other.test', 'gone=z; Max-Age=0'],
      url,
      0,
    );
    expect(next).not.toBeNull();
    const header = cookieHeader(next ?? jar, url, 0) ?? '';
    expect(header).toContain('sid=new');
    expect(header).not.toContain('admin=');
    expect(header).not.toContain('wide=');
    expect(header).not.toContain('gone=');
    expect(cookieHeader(next ?? jar, new URL('https://api.test/admin/x'), 0)).toContain('admin=x');
    // Another origin gets nothing.
    expect(cookieHeader(next ?? jar, new URL('https://evil.test/v1/me'), 0)).toBeNull();
  });

  it('expires a cookie with Max-Age and reports an unchanged jar as null', () => {
    const jar = seedJar(url.origin, { sid: 'seed' });
    const next = absorbSetCookies(jar, ['tmp=1; Max-Age=10'], url, 0) ?? jar;
    expect(cookieHeader(next, url, 5_000)).toContain('tmp=1');
    expect(cookieHeader(next, url, 11_000)).not.toContain('tmp=1');
    expect(absorbSetCookies(next, [], url, 0)).toBeNull();
  });
});

describe('protocol credential shape', () => {
  it('describes where secrets go without any secret, and keeps a stored session id', () => {
    const secret = ['shape', 'secret', 'value', '0123456789'].join('-');
    const parsed = parseProtocolCredential(
      { type: 'hmac', secret, header: 'X-Sig', canonical: '{method}\n{path}' },
      true,
    );
    expect(parsed.sid).toMatch(/^[0-9a-f-]{36}$/);
    const shape = JSON.stringify(protocolShape(parsed));
    expect(shape).not.toContain(secret);
    expect(shape).toContain('x-sig');
    expect(() => parseProtocolCredential({ type: 'hmac', sid: parsed.sid, secret }, true)).toThrow();
    expect(parseProtocolCredential(storableProtocol(parsed), false).sid).toBe(parsed.sid);
  });
});

describe('webhook verification', () => {
  it('verifies an hmac_sha256 delivery, case-insensitively, and derives an id when none is sent', async () => {
    const secret = ['hook', 'secret', 'value', 'abcdef'].join('-');
    const { config } = receiverConfig({ name: 'x', scheme: 'hmac_sha256', secret, signaturePrefix: 'sha256=' });
    const body = '{"a":1}';
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
    const ok = await verifyDelivery(config, secret, new Headers({ 'x-signature': `sha256=${mac}` }), body, 0);
    expect(ok).toMatchObject({ ok: true });
    if (ok.ok) expect(ok.deliveryId).toMatch(/^sha256:/);
    const bad = await verifyDelivery(config, secret, new Headers({ 'x-signature': 'sha256=00' }), body, 0);
    expect(bad).toMatchObject({ ok: false, reason: 'invalid_signature' });
    const missing = await verifyDelivery(config, secret, new Headers(), body, 0);
    expect(missing).toMatchObject({ ok: false, reason: 'missing_signature' });
  });

  it('refuses a short secret and a template without the body', () => {
    expect(() => receiverConfig({ name: 'x', scheme: 'hmac_sha256', secret: 'short' })).toThrow();
    expect(() =>
      receiverConfig({ name: 'x', scheme: 'hmac_sha256', secret: 'x'.repeat(20), signedContent: '{timestamp}' }),
    ).toThrow();
  });
});
