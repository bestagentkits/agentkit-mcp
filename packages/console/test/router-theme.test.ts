import { describe, expect, it } from 'vitest';
import { areaHome, href, onLinkClick, parseRoute, segment } from '../src/app/router.js';
import { parseTheme } from '../src/app/theme.js';

describe('parseRoute', () => {
  it('maps every page to one path', () => {
    expect(parseRoute('/console/cloudflare')).toEqual({ page: 'swarm_cloudflare' });
    expect(parseRoute('/console/swarm/cloudflare')).toEqual({ page: 'swarm_cloudflare' });
    expect(parseRoute('/console/cloudflare/other')).toEqual({ page: 'not_found' });
    expect(parseRoute('/console')).toEqual({ page: 'overview' });
    expect(parseRoute('/console/')).toEqual({ page: 'overview' });
    expect(parseRoute('/console/observability/audit')).toEqual({ page: 'audit' });
    expect(parseRoute('/console/observability/traces')).toEqual({ page: 'traces' });
    expect(parseRoute('/console/observability/traces/abc')).toEqual({ page: 'trace', traceId: 'abc' });
    expect(parseRoute('/console/observability/telemetry')).toEqual({ page: 'telemetry' });
    expect(parseRoute('/console/observability/health')).toEqual({ page: 'health' });
    expect(parseRoute('/console/observability/diagnostics')).toEqual({ page: 'diagnostics' });
    expect(parseRoute('/console/connections')).toEqual({ page: 'connections' });
    expect(parseRoute('/console/connections/a%2Fb')).toEqual({ page: 'connection', id: 'a/b' });
    expect(parseRoute('/console/connections/new')).toEqual({ page: 'connection_new' });
    expect(parseRoute('/console/approvals')).toEqual({ page: 'approvals' });
    expect(parseRoute('/console/swarm')).toEqual({ page: 'swarm' });
    expect(parseRoute('/console/swarm/github')).toEqual({ page: 'swarm_github' });
    expect(parseRoute('/console/swarm/run_1')).toEqual({ page: 'swarm_run', id: 'run_1' });
    expect(parseRoute('/console/swarm/run_1/files')).toEqual({ page: 'swarm_run', id: 'run_1', files: true });
    expect(parseRoute('/console/swarm/run_1/files/extra').page).toBe('not_found');
  });

  it('treats anything else as not found', () => {
    for (const path of [
      '/',
      '/consoles',
      '/console/nope',
      '/console/connections/a/b',
      '/console/observability',
      '/console/approvals/a1',
      '/console/swarm/run_1/events',
    ]) {
      expect(parseRoute(path)).toEqual({ page: 'not_found' });
    }
  });

  it('treats a dot segment parameter, encoded or not, as not found', () => {
    for (const path of [
      '/console/connections/%2E%2E',
      '/console/connections/%2e',
      '/console/connections/..',
      '/console/observability/traces/%2E%2E',
    ]) {
      expect(parseRoute(path), path).toEqual({ page: 'not_found' });
    }
    expect(parseRoute('/console/connections/a..b')).toEqual({ page: 'connection', id: 'a..b' });
  });

  it('round-trips encoded identifiers', () => {
    const id = 'conn id/ü';
    expect(parseRoute(href(`/connections/${segment(id)}`))).toEqual({ page: 'connection', id });
  });
});

describe('areaHome', () => {
  it('leads an area address without a page to its first page', () => {
    for (const [from, to] of [
      ['/console/settings', '/console/settings/permission'],
      ['/console/observability/', '/console/observability/audit'],
      ['/console/skills', '/console/skills/library'],
    ] as const) {
      expect(areaHome(from)).toBe(to);
      expect(parseRoute(to).page).not.toBe('not_found');
    }
    expect(areaHome('/console/settings/permission')).toBeUndefined();
    expect(areaHome('/console/nope')).toBeUndefined();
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

describe('onLinkClick', () => {
  /** A plain left click on an anchor, with only what the handler reads. */
  function click(href: string, attributes: string[] = []) {
    const anchor = {
      target: '',
      getAttribute: (name: string) => (name === 'href' ? href : null),
      hasAttribute: (name: string) => attributes.includes(name),
    };
    const event = {
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: { closest: () => anchor },
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
    };
    return event;
  }

  it('leaves a link the gateway answers itself to the browser', () => {
    const event = click('/console/login', ['data-native']);
    onLinkClick(event as unknown as MouseEvent);
    expect(event.prevented).toBe(false);
  });
});
