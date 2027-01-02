import { describe, expect, it } from 'vitest';
import { slugName } from '../src/app/pages/api-vault-name.js';
import { matching, namedCommands, toolCommands } from '../src/app/shell/command.js';
import type { ShellData } from '../src/app/shell/data.js';
import { searchKeys, sessionMark } from '../src/app/shell/sidebar.js';

const read = <T>(data: T) => ({ last: { data } });
const data = {
  runs: read({ runs: [], more: false }),
  swarmApprovals: read({ approvals: [] }),
  approvals: read({ items: [], nextOffset: null }),
  savedSkills: read({ items: [] }),
  uploads: read([]),
  connections: read({
    items: [
      { id: 'a', name: 'billing', url: 'https://mcp.example.com/mcp', enabled: true, status: 'auth_required' },
      {
        id: 'b',
        name: 'store-api',
        url: 'https://api.example.com/v1',
        enabled: true,
        status: 'connected',
        kind: 'rest',
      },
    ],
  }),
} as unknown as ShellData;

describe('what the palette finds by name', () => {
  const commands = namedCommands(data, 0);

  it('lists what waits, then servers, then API collections', () => {
    expect(commands.map(({ group, label }) => [group, label])).toEqual([
      ['Needs you', 'billing needs you to sign in again'],
      ['Servers', 'billing'],
      ['API collections', 'store-api'],
    ]);
  });

  it('matches a name, a group or an address', () => {
    expect(matching(commands, ' Billing ').map(({ group }) => group)).toEqual(['Needs you', 'Servers']);
    expect(matching(commands, 'api.example').map(({ label }) => label)).toEqual(['store-api']);
    expect(matching(commands, 'nothing like it')).toEqual([]);
    expect(matching(commands, '')).toHaveLength(3);
  });
});

describe('the tools the palette finds', () => {
  it('shows an API endpoint as one, in its collection, after the real tools', () => {
    const found = [
      { name: 'get_order', connectionId: 'b', connection: 'store-api' },
      { name: 'send_invoice', connectionId: 'a', connection: 'billing' },
    ] as Parameters<typeof toolCommands>[0];
    expect(toolCommands(found, data).map(({ group, label }) => [group, label])).toEqual([
      ['Tools', 'send_invoice'],
      ['API endpoints', 'get_order'],
    ]);
  });
});

describe('a name made from what was typed', () => {
  it('turns words into a name the gateway takes', () => {
    expect(slugName('Store API')).toBe('store-api');
    expect(slugName('Đơn hàng - EU')).toBe('don-hang-eu');
    expect(slugName('2024 orders')).toBe('api-2024-orders');
    expect(slugName('  _My_API!  ')).toBe('my_api');
    expect(slugName('A very long name that does not fit at all')).toBe('a-very-long-name-that-does-not-f');
  });

  it('keeps a valid name and makes nothing out of nothing', () => {
    expect(slugName('orders--v2_')).toBe('orders--v2_');
    expect(slugName('!!!')).toBe('');
  });
});

describe('the sidebar marks', () => {
  const run = (state: string, finished: boolean) =>
    ({ state, finished, cancelRequested: false }) as Parameters<typeof sessionMark>[0];

  it('tells a run that waits for the person from one that works or ended', () => {
    expect(sessionMark(run('waiting_approval', false))).toBe('needs');
    expect(sessionMark(run('active', false))).toBe('live');
    expect(sessionMark(run('completed', true))).toBe('done');
    expect(sessionMark(run('failed', true))).toBe('failed');
    expect(sessionMark(run('cancelled', true))).toBe('ended');
  });

  it('names the search keys as the computer does', () => {
    expect(searchKeys('MacIntel')).toBe('⌘K');
    expect(searchKeys('Win32')).toBe('Ctrl K');
    expect(searchKeys('Linux x86_64')).toBe('Ctrl K');
  });
});
