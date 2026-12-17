import { describe, expect, it } from 'vitest';
import { EvidenceError, LOG_LIMITS, sanitizeLog } from '../../src/apivault/sync/evidence-log.js';
import { SourceError, validateSource } from '../../src/apivault/sync/source-model.js';
import { samplesOfLog, suggest } from '../../src/apivault/sync/suggest.js';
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
