import type { JobEnvelope } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import {
  downloadTarget,
  exportBody,
  exportJobState,
  isInlineExport,
  MAX_RECIPIENTS,
  parseRecipients,
  readDiagnosticsFilters,
  requestFilters,
  shareBody,
} from '../src/app/diagnostics.js';
import { sinceFor } from '../src/app/format.js';

const NOW = Date.UTC(2026, 0, 2, 12);
const DAY_BEFORE = sinceFor(24, NOW);

const job = (patch: Partial<JobEnvelope['job']>): JobEnvelope['job'] =>
  ({
    id: 'j1',
    status: 'running',
    statusMessage: null,
    result: null,
    error: null,
    ...patch,
  }) as JobEnvelope['job'];

describe('diagnostics filters', () => {
  it('reads known values from the URL and drops the rest', () => {
    const filters = readDiagnosticsFilters(
      new URLSearchParams('source=traces&hours=7&outcome=denied&severity=loud&connectionId=c1'),
    );
    expect(filters).toEqual({
      source: 'traces',
      hours: 24,
      outcome: 'denied',
      severity: '',
      action: '',
      connectionId: 'c1',
      errorCode: '',
    });
    expect(readDiagnosticsFilters(new URLSearchParams('source=secrets')).source).toBe('audit');
  });

  it('sends only the filters set, anchored at the moment of the request', () => {
    const audit = readDiagnosticsFilters(new URLSearchParams('outcome=error&action=%20gateway.tool.call%20'));
    expect(requestFilters(audit, NOW)).toEqual({ since: DAY_BEFORE, outcome: 'error', action: 'gateway.tool.call' });
    expect(exportBody(audit, 'csv', NOW)).toEqual({
      source: 'audit',
      format: 'csv',
      filters: requestFilters(audit, NOW),
    });
  });

  it('gives a traces request the window and connection only', () => {
    const traces = readDiagnosticsFilters(new URLSearchParams('source=traces&outcome=error&connectionId=c1'));
    expect(requestFilters(traces, NOW)).toEqual({ since: DAY_BEFORE, connectionId: 'c1' });
    expect(shareBody(traces, ['bob'], 3600, NOW)).toEqual({
      source: 'traces',
      filters: { since: DAY_BEFORE, connectionId: 'c1' },
      recipients: ['bob'],
      expiresInSeconds: 3600,
    });
  });
});

describe('share recipients', () => {
  it('splits on commas and whitespace and removes duplicates', () => {
    expect(parseRecipients('bob, carol\n bob\n\n', 'alice')).toEqual({ ok: true, recipients: ['bob', 'carol'] });
  });

  it('refuses an empty list, too many people, a malformed subject and the sender', () => {
    expect(parseRecipients('  ', 'alice')).toMatchObject({ ok: false });
    const many = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, index) => `user-${index}`).join(',');
    expect(parseRecipients(many, 'alice')).toMatchObject({ ok: false, reason: expect.stringMatching(/at most/) });
    expect(parseRecipients('bob café', 'alice')).toMatchObject({ ok: false, reason: expect.stringMatching(/ASCII/) });
    expect(parseRecipients('bob alice', 'alice')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/yourself/),
    });
    expect(parseRecipients('x'.repeat(257), 'alice')).toMatchObject({ ok: false });
  });
});

describe('export answers', () => {
  it('tells an inline export from a job', () => {
    expect(isInlineExport({ delivery: 'inline' } as Parameters<typeof isInlineExport>[0])).toBe(true);
    expect(isInlineExport({ delivery: 'job' } as Parameters<typeof isInlineExport>[0])).toBe(false);
  });

  it('reads a job as running, ready with its artifact, or failed', () => {
    expect(exportJobState(job({ statusMessage: 'page 2' }))).toEqual({ state: 'running', message: 'page 2' });
    const artifact = { delivery: 'artifact', recordCount: 3, artifact: { id: 'a1' } };
    expect(exportJobState(job({ status: 'completed', result: artifact }))).toEqual({ state: 'ready', artifact });
    expect(exportJobState(job({ status: 'completed', result: { error: { message: 'too big' } } }))).toEqual({
      state: 'failed',
      message: 'too big',
    });
    expect(exportJobState(job({ status: 'completed', result: null }))).toMatchObject({ state: 'failed' });
    expect(exportJobState(job({ status: 'cancelled' }))).toEqual({
      state: 'failed',
      message: 'The export job was cancelled',
    });
    expect(exportJobState(job({ status: 'failed', error: { code: -32603, message: 'store down' } }))).toEqual({
      state: 'failed',
      message: 'store down',
    });
  });

  it('fetches a download target only from its own origin', () => {
    const origin = 'https://gateway.example';
    expect(downloadTarget('https://gateway.example/api/v1/artifact-transfers/t1', origin)).toBe(
      'https://gateway.example/api/v1/artifact-transfers/t1',
    );
    // The configured address while the console is open at another of the gateway's addresses.
    expect(downloadTarget('https://public.example/api/v1/artifact-transfers/t1', origin)).toBe(
      'https://gateway.example/api/v1/artifact-transfers/t1',
    );
    expect(downloadTarget('https://storage.example/t1', origin)).toBeNull();
    expect(downloadTarget('/relative', origin)).toBeNull();
  });
});
