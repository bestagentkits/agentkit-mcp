import type { DiagnosticRecord } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { bodyFields } from '../src/app/pages/api-vault-operations.js';
import { askedBy, callName } from '../src/app/pages/audit-table.js';
import { readAllTools, toolCounts } from '../src/app/pages/connections.js';
import { firstGroup } from '../src/app/pages/skills.js';

describe('tool counts', () => {
  it('reads the catalog in pages of 25 until none is left', async () => {
    const asked: unknown[] = [];
    const client = {
      get: async (_route: string, _params: unknown, query: { offset: number }) => {
        asked.push(query);
        const nextOffset = query.offset === 0 ? 25 : null;
        const items = [{ connectionId: 'c1', state: 'active' }];
        return { ok: true as const, data: { items, nextOffset }, status: 200, receivedAt: 0 };
      },
    };
    const answer = await readAllTools(client as never);
    expect(asked).toEqual([
      { kind: 'mcp', limit: 25, offset: 0 },
      { kind: 'mcp', limit: 25, offset: 25 },
    ]);
    expect(toolCounts(answer.ok ? answer.data : undefined)?.get('c1')).toBe(2);
  });
});

describe('audit records', () => {
  const record = (patch: object) =>
    ({
      action: 'gateway.tool.invoke',
      target: 'conn-1/push_files',
      principal: { kind: 'user', clientId: '0b8f7c1e-1a2b-4c3d-8e9f-0123456789ab' },
      correlation: { connectionId: 'conn-1' },
      ...patch,
    }) as unknown as DiagnosticRecord;

  it('names the call and the asker without identifiers', () => {
    expect(callName(record({}))).toEqual({ tool: 'push_files', text: 'push_files' });
    expect(callName(record({ action: 'gateway.connection.refresh' })).text).toBe('Updated a tool list');
    expect(callName(record({ action: 'gateway.something.new_step' })).text).toBe('Something new step');
    expect(askedBy(record({}))).toBe('User');
  });
});

describe('operation request fields', () => {
  it('lists body fields with their required mark', () => {
    const fields = bodyFields({
      required: ['amount'],
      properties: { amount: { type: 'integer' }, meta: { properties: { memo: { description: 'Note' } } } },
    });
    expect(fields.map(({ name, required }) => [name, required])).toEqual([
      ['amount', true],
      ['meta', false],
      ['meta.memo', false],
    ]);
  });
});

describe('the skill group the page opens on', () => {
  const groups = { kits: [], kitsRead: true, installed: 0, libraryFailed: false, core: 0, examples: 0 };
  it('is the first group with something in it', () => {
    expect(firstGroup({ ...groups, core: 3 })).toBe('core');
    expect(firstGroup({ ...groups, examples: 2 })).toBe('examples');
    expect(firstGroup({ ...groups, installed: 1, examples: 2 })).toBe('installed');
    expect(firstGroup({ ...groups, libraryFailed: true, examples: 2 })).toBe('installed');
  });
});
