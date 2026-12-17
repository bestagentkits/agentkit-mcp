import { describe, expect, it } from 'vitest';
import { EvidenceError, LOG_LIMITS, sanitizeLog } from '../../src/apivault/sync/evidence-log.js';
import { inferSchema, mergeAll, mergeBudget, mergeSchema, personalName } from '../../src/apivault/sync/infer-schema.js';
import { SourceError, validateSource } from '../../src/apivault/sync/source-model.js';
import { samplesOfLog, suggest, valueSegment } from '../../src/apivault/sync/suggest.js';
import { CANARY, canaryForms } from '../upstream/fake-rest.js';

/**
 * The pure parts of API Vault sync (ADR 0045): log sanitization, source validation and suggestions,
 * without a gateway. Nothing here reads storage or the network.
 */

const ENVIRONMENTS = [{ name: 'prod', baseUrl: 'https://api.rest.test/v1' }];
const line = (entry: Record<string, unknown>) => JSON.stringify(entry);

function errorOf(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    if (error instanceof EvidenceError || error instanceof SourceError) return error.code;
    throw error;
  }
}

describe('sanitizeLog', () => {
  it('reads JSON lines, removes credentials by rule and keeps types only', () => {
    const log = [
      line({
        method: 'POST',
        url: `https://api.rest.test/v1/sessions/${'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'}/items?token=${encodeURIComponent(CANARY)}&page=2`,
        status: 201,
        requestBody: { label: 'secret label', count: 3, password: CANARY },
        responseBody: { id: 'x', note: CANARY },
      }),
      line({
        method: 'POST',
        url: 'https://api.rest.test/v1/login',
        requestContentType: 'application/x-www-form-urlencoded',
        requestBody: `user=ada-lovelace-7&password=${CANARY}`,
      }),
    ].join('\n');
    const sanitized = sanitizeLog(log, 'network_log', ENVIRONMENTS);
    expect(sanitized.format).toBe('network_log');
    expect(sanitized.observations).toHaveLength(2);
    const [first, second] = sanitized.observations;
    expect(first?.path).toBe('/sessions/{param}/items');
    expect(first?.query).toEqual({ page: 'integer' });
    expect(second?.requestOther).toBe(true);
    expect(second?.requestBody).toBeNull();
    const kinds = sanitized.secretsRemoved.map((entry) => entry.kind);
    expect(kinds).toContain('credential_query');
    expect(kinds).toContain('path_segment');
    const text = JSON.stringify(sanitized);
    for (const form of canaryForms()) expect(text).not.toContain(form);
    expect(text).not.toContain('secret label');
    expect(text).not.toContain('ada-lovelace-7');
  });

  it('refuses what it cannot read or sanitize', () => {
    expect(errorOf(() => sanitizeLog('not json', 'auto', ENVIRONMENTS))).toBe('invalid_log');
    expect(errorOf(() => sanitizeLog('x'.repeat(LOG_LIMITS.maxLogBytes + 1), 'auto', ENVIRONMENTS))).toBe(
      'log_too_large',
    );
    const other = line({ method: 'GET', url: 'https://other.test/v1/users/1', status: 200 });
    expect(errorOf(() => sanitizeLog(other, 'network_log', ENVIRONMENTS))).toBe('origin_mismatch');
    const keyed = line({
      method: 'GET',
      url: 'https://api.rest.test/v1/users/1',
      status: 200,
      responseBody: { 'sk-live-4f8a9b2c7d1e6f3a5b0c9d8e7f6a5b4c': 1 },
    });
    expect(errorOf(() => sanitizeLog(keyed, 'network_log', ENVIRONMENTS))).toBe('secret_in_log');
  });

  it('suggests an undeclared parameter and a new operation from enough evidence', () => {
    const entries = [1, 2].map((n) =>
      line({ method: 'GET', url: `https://api.rest.test/v1/users/${n}?expand=true`, status: 200 }),
    );
    entries.push(line({ method: 'GET', url: 'https://api.rest.test/v1/orders/7', status: 200 }));
    const sanitized = sanitizeLog(entries.join('\n'), 'network_log', ENVIRONMENTS);
    const operations = [
      {
        name: 'get_user',
        method: 'GET' as const,
        path: '/users/{id}',
        parameters: [{ name: 'id', in: 'path' as const, required: true, schema: { type: 'string' } }],
        risk: 'read' as const,
      },
    ];
    const samples = samplesOfLog(operations, sanitized.observations);
    const result = suggest(operations, { samples, from: 'log', minEvidence: 2 });
    expect(result.suggestions.map((entry) => `${entry.kind}:${entry.at}`)).toContain('parameter_undeclared:expand');
    // One call to /orders/7 is below the evidence threshold.
    expect(result.suggestions.some((entry) => entry.kind === 'operation_undeclared')).toBe(false);
    expect(result.changed).toEqual(['get_user']);
  });
});

describe('sanitized evidence bounds', () => {
  const entry = (url: string, extra: Record<string, unknown> = {}) => ({ method: 'GET', url, status: 200, ...extra });

  it('reads JSON lines in auto mode, though they start like one JSON object', () => {
    const two = [entry('https://api.rest.test/v1/users/1'), entry('https://api.rest.test/v1/users/2')]
      .map((value) => JSON.stringify(value))
      .join('\n');
    const sanitized = sanitizeLog(two, 'auto', ENVIRONMENTS);
    expect(sanitized.format).toBe('network_log');
    expect(sanitized.observations).toHaveLength(2);
    // A broken line is still refused, and a single broken object too.
    expect(
      errorOf(() => sanitizeLog(`${JSON.stringify(entry('https://api.rest.test/v1/a'))}\n{"x":`, 'auto', ENVIRONMENTS)),
    ).toBe('invalid_log');
    expect(errorOf(() => sanitizeLog('{"log": ', 'auto', ENVIRONMENTS))).toBe('invalid_log');
    expect(errorOf(() => sanitizeLog('{"log": ', 'har', ENVIRONMENTS))).toBe('invalid_log');
  });

  it('never reports a header name outside the credential headers it knows', () => {
    const name = `X-ghp_${'a'.repeat(36)}`;
    const sanitized = sanitizeLog(
      JSON.stringify([
        entry('https://api.rest.test/v1/users/1', {
          requestHeaders: { [name]: 'Bearer abcdefghijklmnop', Authorization: `Bearer ${CANARY}` },
        }),
      ]),
      'network_log',
      ENVIRONMENTS,
    );
    const where = sanitized.secretsRemoved.map((removal) => removal.at);
    expect(where).toContain('entries[0].headers.<redacted>');
    expect(where).toContain('entries[0].headers.authorization');
    expect(JSON.stringify(sanitized).toLowerCase()).not.toContain('ghp_');
  });

  it('keeps no key shaped like personal data or a record id as a property name', () => {
    const dropped: string[] = [];
    const schema = inferSchema(
      {
        byEmail: { 'carol@example.com': 1 },
        '+1 (415) 555-0100': true,
        '4155550100': 1,
        '123e4567-e89b-12d3-a456-426614174000': 1,
        '9f86d081884c7d65': 1,
        user_id: 1,
        v2: 1,
        createdAt: 1,
      },
      { onSecretName: () => undefined, onTruncated: (at) => dropped.push(at) },
    );
    expect(Object.keys(schema.properties as object).sort()).toEqual(['byEmail', 'createdAt', 'user_id', 'v2']);
    expect(dropped.length).toBe(5);
    for (const key of ['user_id', 'createdAt', 'v2', 'items', 'address2']) expect(personalName(key), key).toBe(false);
  });

  it('parametrizes path segments that read as values in new operations', () => {
    // A synthetic share token, built at run time.
    const shareToken = ['Xk9f', 'Q2mZ', '7pL3'].join('');
    for (const segment of [shareToken, '9f86d081884c7d65', 'xk9fq2mz7pl3', '12345', 'a1b2c3d4e5']) {
      expect(valueSegment(segment), segment).toBe(true);
    }
    for (const segment of ['download', 'userProfile', 'v1', 'v20240101', 'oauth2', 'items', 'ipv6']) {
      expect(valueSegment(segment), segment).toBe(false);
    }
    const log = JSON.stringify([
      entry(`https://api.rest.test/v1/share/${shareToken}/download`),
      entry(`https://api.rest.test/v1/share/${shareToken}/download`),
    ]);
    const sanitized = sanitizeLog(log, 'network_log', ENVIRONMENTS);
    const result = suggest([], { samples: samplesOfLog([], sanitized.observations), from: 'log', minEvidence: 2 });
    expect(result.operations.map((operation) => operation.path)).toEqual(['/share/{id}/download']);
    expect(JSON.stringify(result)).not.toContain(shareToken);
  });

  it('merges in place without changing what it reads, within the property cap and the budget', () => {
    const first = { type: 'object', properties: { a: { type: 'integer' } } };
    const second = { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'string' } } } } };
    const copy = JSON.parse(JSON.stringify(second));
    const merged = mergeAll([first, second], mergeBudget());
    expect(merged).toEqual({
      type: 'object',
      properties: { a: { type: 'integer' }, b: { type: 'object', properties: { c: { type: 'string' } } } },
    });
    expect(first).toEqual({ type: 'object', properties: { a: { type: 'integer' } } });
    expect(second).toEqual(copy);
    const added = (merged.properties as Record<string, Record<string, unknown>>).b as Record<string, unknown>;
    added.extra = true;
    expect(second).toEqual(copy);
    // A merged object keeps at most maxProperties properties, and says it cut.
    const cut: string[] = [];
    const wide = (prefix: string) => ({
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`${prefix}${i}`, { type: 'integer' }])),
    });
    const capped = mergeSchema(
      wide('x'),
      wide('y'),
      mergeBudget((at) => cut.push(at)),
    );
    expect(Object.keys(capped.properties as object)).toHaveLength(64);
    expect(cut).toEqual(['$']);
  });

  it('suggests from 1000 distinct body shapes in linear time', () => {
    const entries = Array.from({ length: 1000 }, (_, i) => ({
      method: 'POST',
      url: 'https://api.rest.test/v1/things',
      status: 200,
      requestBody: Object.fromEntries(Array.from({ length: 50 }, (_, k) => [`k${i}_${k}`, 1])),
      requestContentType: 'application/json',
    }));
    const start = performance.now();
    const sanitized = sanitizeLog(JSON.stringify(entries), 'network_log', ENVIRONMENTS);
    const result = suggest([], { samples: samplesOfLog([], sanitized.observations), from: 'log', minEvidence: 2 });
    // Was 20 seconds and more, quadratic in the shapes; now bounded by the merge caps.
    expect(performance.now() - start).toBeLessThan(2000);
    expect(result.truncated).toEqual(['post_things.body']);
    const body = result.operations[0]?.body?.schema as { properties: object };
    expect(Object.keys(body.properties)).toHaveLength(64);
    expect(JSON.stringify(result.operations).length).toBeLessThan(10_000);
  });
});

describe('validateSource', () => {
  it('builds raw-file URLs and refuses traversal and credentials', () => {
    const pinned = validateSource({
      kind: 'git',
      provider: 'github',
      repository: 'acme/api',
      ref: 'f'.repeat(40),
      path: 'openapi.json',
    });
    expect(pinned.git?.pinned).toBe(true);
    expect(pinned.url).toBe(`https://raw.githubusercontent.com/acme/api/${'f'.repeat(40)}/openapi.json`);
    expect(
      errorOf(() => validateSource({ kind: 'git', provider: 'gitlab', repository: 'a/../b', ref: 'main', path: 'x' })),
    ).toBe('invalid_source');
    expect(errorOf(() => validateSource({ kind: 'openapi_url', url: 'https://docs.test/a b' }))).toBe('invalid_source');
    expect(
      errorOf(() => validateSource({ kind: 'openapi_url', url: `https://docs.test/openapi.json?key=${CANARY}` })),
    ).toBe('secret_in_url');
  });
});
