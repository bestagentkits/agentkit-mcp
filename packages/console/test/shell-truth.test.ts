import { describe, expect, it } from 'vitest';
import { homeLead, settledToday, signInItems } from '../src/app/pages/waiting-items.js';
import { viewOf } from '../src/app/router.js';
import { checkState } from '../src/app/shell/data.js';
import { currentArea } from '../src/app/shell/sidebar.js';
import { effectiveDark } from '../src/app/theme.js';

const answered = { result: { ok: true } } as Parameters<typeof checkState>[0][number];
const failed = { result: { ok: false } } as Parameters<typeof checkState>[0][number];
const unread = { result: undefined };

describe('whether the queue was really read', () => {
  it('is still checking while a source or the capability document has not answered', () => {
    expect(checkState([answered, unread], 'read', true, false)).toEqual({ checking: true, unchecked: false });
    expect(checkState([answered], 'loading', true, false).checking).toBe(true);
    expect(checkState([answered], 'loading', false, false).checking).toBe(false);
  });

  it('does not count a failed, partial or unknown source as empty', () => {
    expect(checkState([answered, failed], 'read', true, false).unchecked).toBe(true);
    expect(checkState([answered], 'failed', true, false).unchecked).toBe(true);
    expect(checkState([answered], 'read', true, true).unchecked).toBe(true);
    expect(checkState([answered], 'read', true, false)).toEqual({ checking: false, unchecked: false });
  });

  it('says agents go on only when nothing stops them', () => {
    const calm = { items: 0, reads: true, settled: true };
    expect(homeLead({ ...calm, agents: 'working' })).toContain('can go on');
    expect(homeLead({ ...calm, agents: 'unknown' })).toBe('No decision is waiting.');
    expect(homeLead({ ...calm, agents: 'stopped' })).toBe('No decision is waiting.');
    expect(homeLead({ ...calm, settled: false, agents: 'working' })).toBe('');
  });
});

describe('what Needs you lists', () => {
  const connection = { id: 'c1', name: 'GitHub', enabled: true, status: 'auth_required', createdAt: 1_000 };

  it('counts a lapsed server sign-in only while the server is on', () => {
    const rows = [connection, { ...connection, id: 'c2', enabled: false }] as unknown as Parameters<
      typeof signInItems
    >[0];
    expect(signInItems(rows).map(({ id, href }) => [id, href])).toEqual([['c1', '/console/connections/c1']]);
  });

  it('lists as settled today only what was answered or ran out today', () => {
    const now = new Date(2026, 11, 29, 12).getTime();
    const call = { id: 'a', connectionId: 'c1', toolName: 't', requesterClientId: 'x', createdAt: now - 1_000 };
    const rows = [
      { ...call, status: 'denied', decidedAt: now - 500, expiresAt: now + 1_000 },
      { ...call, id: 'b', status: 'pending', decidedAt: null, expiresAt: now + 1_000 },
      { ...call, id: 'c', status: 'approved', decidedAt: now - 48 * 3_600_000, expiresAt: now },
    ] as unknown as Parameters<typeof settledToday>[0];
    expect(settledToday(rows, [], now).map(({ id, sub }) => [id, sub])).toEqual([['a', 'Declined · on c1']]);
  });
});

describe('shell choices', () => {
  it('toggles the theme from what is on screen', () => {
    expect(effectiveDark('system', true)).toBe(true);
    expect(effectiveDark('light', true)).toBe(false);
  });

  it('keeps the older models address under Settings', () => {
    const query = new URLSearchParams('view=models');
    expect(viewOf(query)).toBe('providers');
    expect(currentArea('swarm', query)).toBe('settings');
  });
});
