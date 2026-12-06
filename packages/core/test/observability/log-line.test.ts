import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorCodeOf, LOG_SCHEMA, logFailure, logLine, writeLog } from '../../src/observability/log-line.js';

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

afterEach(() => vi.restoreAllMocks());

describe('log/v1 line', () => {
  it('carries the fixed fields and server-issued correlation ids', () => {
    const line = logLine(
      {
        severity: 'error',
        component: 'gateway.tool',
        event: 'call_bookkeeping_failed',
        outcome: 'error',
        error: new TypeError('boom'),
        correlation: { invocationId: '6f1c2a9e-0000-4000-8000-000000000001', connectionId: 'conn-1' },
      },
      NOW,
    );
    expect(line).toEqual({
      schema: LOG_SCHEMA,
      eventTime: '2026-12-06T12:00:00.000Z',
      ingestTime: '2026-12-06T12:00:00.000Z',
      severity: 'error',
      component: 'gateway.tool',
      event: 'call_bookkeeping_failed',
      outcome: 'error',
      errorCode: 'type_error',
      errorClass: 'TypeError',
      correlation: {
        requestId: null,
        invocationId: '6f1c2a9e-0000-4000-8000-000000000001',
        approvalId: null,
        connectionId: 'conn-1',
        jobId: null,
      },
    });
  });

  it('never writes an exception message, stack, payload or free text it did not choose', () => {
    const secret = 'Bearer sk-live0123456789abcdefghij person@example.com';
    const error = new Error(`upstream said ${secret}`);
    error.name = `Evil\n${secret}`;
    const line = JSON.stringify(
      logLine({
        severity: 'error',
        component: `gateway.${secret}`,
        event: '<script>',
        outcome: 'error',
        errorCode: 'Not A Code',
        error,
        correlation: { invocationId: secret, approvalId: '../../etc/passwd x' },
      }),
    );
    expect(line).not.toContain('upstream said');
    expect(line).not.toContain('sk-live');
    expect(line).not.toContain('example.com');
    expect(line).not.toContain('<script>');
    expect(line).not.toContain('stack');
    expect(JSON.parse(line)).toMatchObject({
      component: 'invalid',
      event: 'invalid',
      errorCode: 'invalid',
      errorClass: 'unknown',
      correlation: { invocationId: null, approvalId: null },
    });
  });

  it('derives a fixed failure category from the class name only', () => {
    const abort = new Error('aborted by peer');
    abort.name = 'AbortError';
    expect(errorCodeOf(abort)).toBe('aborted');
    expect(errorCodeOf(new RangeError('x'))).toBe('range_error');
    expect(errorCodeOf(new Error('x'))).toBe('internal_error');
    expect(errorCodeOf('a thrown string')).toBe('internal_error');
    expect(logLine({ severity: 'warning', component: 'gateway.ema', event: 'x', outcome: 'error' }).errorClass).toBe(
      null,
    );
  });

  it('writes one JSON line to the stream its severity names', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    logFailure('gateway.scheduled', 'purge_failed', new Error('disk I/O error at /var/secret'));
    writeLog({ severity: 'warning', component: 'gateway.ema', event: 'issuer_keys_unavailable', outcome: 'error' });
    writeLog({ severity: 'info', component: 'gateway.audit', event: 'note', outcome: 'success' });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]).toHaveLength(1);
    const line = String(error.mock.calls[0]?.[0]);
    expect(line).not.toContain('disk I/O');
    expect(JSON.parse(line)).toMatchObject({ schema: 'log/v1', event: 'purge_failed', errorClass: 'Error' });
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({ severity: 'warning' });
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ severity: 'info' });
  });
});
