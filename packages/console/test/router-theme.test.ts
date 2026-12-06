import { describe, expect, it } from 'vitest';
import { href, parseRoute, segment } from '../src/app/router.js';
import { parseTheme } from '../src/app/theme.js';

describe('parseRoute', () => {
  it('maps every page to one path', () => {
    expect(parseRoute('/console')).toEqual({ page: 'overview' });
    expect(parseRoute('/console/')).toEqual({ page: 'overview' });
    expect(parseRoute('/console/observability/audit')).toEqual({ page: 'audit' });
    expect(parseRoute('/console/observability/traces')).toEqual({ page: 'traces' });
    expect(parseRoute('/console/observability/traces/abc')).toEqual({ page: 'trace', traceId: 'abc' });
    expect(parseRoute('/console/observability/telemetry')).toEqual({ page: 'telemetry' });
    expect(parseRoute('/console/observability/health')).toEqual({ page: 'health' });
    expect(parseRoute('/console/connections')).toEqual({ page: 'connections' });
    expect(parseRoute('/console/connections/a%2Fb')).toEqual({ page: 'connection', id: 'a/b' });
  });

  it('treats anything else as not found', () => {
    for (const path of ['/', '/consoles', '/console/nope', '/console/connections/a/b', '/console/observability']) {
      expect(parseRoute(path)).toEqual({ page: 'not_found' });
    }
  });

  it('round-trips encoded identifiers', () => {
    const id = 'conn id/ü';
    expect(parseRoute(href(`/connections/${segment(id)}`))).toEqual({ page: 'connection', id });
  });
});

describe('href', () => {
  it('keeps only set query values', () => {
    expect(href('/observability/audit', { hours: '24', outcome: '', action: undefined })).toBe(
      '/console/observability/audit?hours=24',
    );
    expect(href('')).toBe('/console');
  });
});

describe('parseTheme', () => {
  it('falls back to the system theme', () => {
    expect(parseTheme('dark')).toBe('dark');
    expect(parseTheme('light')).toBe('light');
    expect(parseTheme('neon')).toBe('system');
    expect(parseTheme(null)).toBe('system');
  });
});
