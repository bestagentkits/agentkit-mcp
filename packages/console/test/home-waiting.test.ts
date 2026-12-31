import { describe, expect, it } from 'vitest';
import { createClient } from '../src/app/api.js';
import { callItems, historyItems, homeHeadline, homeLead, skillItems } from '../src/app/pages/waiting-items.js';
import { readSavedSkills } from '../src/app/shell/data.js';

const quiet = { loading: false, failed: false };
type Approval = Parameters<typeof callItems>[0][number];
const approval = (over: Partial<Approval>) =>
  ({
    id: 'a1',
    connectionId: 'c1',
    toolName: 'delete_branch',
    requesterClientId: 'codex',
    status: 'pending',
    createdAt: 1_000,
    expiresAt: 3_601_000,
    ...over,
  }) as Approval;

describe('what Home says waits', () => {
  it('counts in words, and never calls an unread queue calm', () => {
    expect(homeHeadline(null, { loading: true, failed: false })).toBe('Checking what needs you');
    expect(homeHeadline(null, quiet)).toBe('Home');
    expect(homeHeadline({ count: 0, more: false }, quiet)).toBe('Nothing needs you');
    expect(homeHeadline({ count: 0, more: false }, { loading: false, failed: true })).toBe(
      'Not everything could be checked',
    );
    expect(homeHeadline({ count: 1, more: false }, quiet)).toBe('One thing needs you');
    expect(homeHeadline({ count: 3, more: false }, quiet)).toBe('Three things need you');
    expect(homeHeadline({ count: 12, more: false }, quiet)).toBe('12 things need you');
    expect(homeHeadline({ count: 50, more: true }, quiet)).toBe('More than 50 things need you');
  });

  it('words a workflow an agent asks to save as a change, not a call', () => {
    const change = approval({ connectionId: 'workflow:report', toolName: 'mcp_save_workflow' });
    expect(callItems([change], [], 1_000)[0]).toMatchObject({
      title: 'codex wants to save the workflow report',
      sub: 'Workflow · ends in 1 hour',
    });
    expect(historyItems([{ ...change, status: 'consumed' }], [], 1_000)[0]).toMatchObject({
      title: 'codex asked to save the workflow report',
      sub: 'Approved and saved',
    });
  });

  it('offers to decide a held call only while it can still be decided', () => {
    const names = [{ id: 'c1', name: 'GitHub' }] as unknown as Parameters<typeof callItems>[1];
    const [open] = callItems([approval({})], names, 1_000);
    expect(open).toMatchObject({
      title: 'codex wants to run delete_branch',
      sub: 'On GitHub · ends in 1 hour',
      href: '/console/approvals?approval=a1',
      decide: true,
    });
    expect(callItems([approval({})], names, 4_000_000)[0]?.decide).toBe(false);
    expect(historyItems([approval({ status: 'denied' })], names, 1_000)[0]).toMatchObject({
      sub: 'Declined · on GitHub',
      decide: false,
    });
  });

  it('lists a saved skill that waits for approval, with the page that approves it', () => {
    const text = { description: 'd', instructions: 'i', savedBy: 'claude', savedAt: 5 };
    const skill = { uri: 'skill://saved/weekly/SKILL.md', revision: 1 };
    const items = skillItems([
      { ...skill, name: 'weekly', active: null, waiting: text },
      { ...skill, name: 'in-use', active: text, waiting: null },
    ]);
    expect(items).toEqual([
      expect.objectContaining({
        kind: 'skill',
        title: 'The skill weekly waits for your approval',
        sub: 'Saved by claude. Your agents do not use this version until you approve it.',
        href: '/console/memory',
        action: 'Review',
        at: 5,
      }),
    ]);
    const lead = { items: 1, savedOnly: true, reads: true, settled: false, agents: 'working' as const };
    expect(homeLead(lead)).toBe('Your agents use what they saved once you approve it.');
  });

  it('counts no saved skills, and no failure, on a gateway with memory off', async () => {
    const client = createClient({
      csrf: () => 'csrf',
      fetch: async () =>
        Response.json({ error: 'memory_unavailable', error_description: 'Memory is off' }, { status: 404 }),
    });
    expect(await readSavedSkills(client)).toMatchObject({ ok: true, data: { items: [] } });
  });
});
