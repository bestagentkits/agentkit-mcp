import { describe, expect, it } from 'vitest';
import { NAV, TITLES } from '../src/app/app.js';
import { needText, serverPage, serverState, setupSummary } from '../src/app/pages/setup.js';
import { parseRoute } from '../src/app/router.js';

const need = (blocks: boolean) => ({ code: 'sign_in_needed' as const, message: 'The sign-in ended', blocks });
const server = (needs: ReturnType<typeof need>[], toolsWaiting = 0) => ({ needs, toolsWaiting });

describe('setup page', () => {
  it('routes the one link agents hand out, each server once', () => {
    expect(parseRoute('/console/setup/github/billing')).toEqual({ page: 'setup', servers: ['github', 'billing'] });
    expect(parseRoute('/console/setup/github/github/')).toEqual({ page: 'setup', servers: ['github'] });
    for (const path of ['/console/setup', '/console/setup//github', '/console/setup/%2E%2E']) {
      expect(parseRoute(path)).toEqual({ page: 'not_found' });
    }
    expect(TITLES.setup).toBe('Finish setup');
    expect(NAV.flatMap((group) => group.items).some((item) => item.pages.includes('setup'))).toBe(true);
  });

  it('says what is left, what can wait and when to go back to the agent', () => {
    expect(serverState(server([]))).toBe('ready');
    expect(serverState(server([need(false)]))).toBe('soon');
    expect(serverState(server([need(false), need(true)]))).toBe('needed');
    // The page cannot know whether the run uses them.
    expect(serverState(server([], 2))).toBe('soon');
    expect(setupSummary([server([need(true)]), server([])])).toBe('1 of 2 servers needs you.');
    expect(setupSummary([server([need(true)]), server([], 1)])).toBe('1 of 2 servers needs you.');
    expect(setupSummary([server([need(true)]), server([need(true)])])).toBe('2 of 2 servers need you.');
    expect(setupSummary([server([], 1)])).toContain('if your agent asked for one of them');
    expect(setupSummary([server([need(false)])])).toContain('can start');
    expect(setupSummary([server([])])).toContain('Go back to your agent');
  });

  it('writes a time as the rest of the console does', () => {
    const text = needText('The sign-in ends at 2026-12-24T10:00:00.000Z and cannot be renewed');
    expect(text).toMatch(/^The sign-in ends at .*2026.* and cannot be renewed$/);
    expect(text).not.toContain('000Z');
    expect(needText('The server is turned off')).toBe('The server is turned off');
  });

  it('opens each server on the page of its kind', () => {
    expect(serverPage({ kind: 'rest', connectionId: 'c 1' })).toBe('/console/api-vault/c%201');
    expect(serverPage({ kind: 'mcp', connectionId: 'c1' })).toBe('/console/connections/c1');
  });
});
