import { afterEach, describe, expect, it, vi } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS } from '../../src/store/sql.js';
import { auditRows, type Payload } from './gateway-harness.js';
import { SHARING_ON, sharedWorkspace, sharingSetup } from './sharing-harness.js';

/**
 * An approval covers every change of an operation since the last one, so whoever made any of them
 * cannot give it (ADR 0033, "Rights"), not only whoever made the last.
 */

const CONSOLE = 'the-console';

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup({ withConsole = false } = {}) {
  const h = await sharingSetup({
    credential: { type: 'none' },
    env: { ...SHARING_ON, ...(withConsole ? { CONSOLE_ENABLED: 'true', CONSOLE_OAUTH_CLIENT_ID: CONSOLE } : {}) },
  });
  const base = `/connections/${h.connectionId}`;
  const as = (client: string) => h.token('mcp:manage', 'owner-1', client);
  const tool = async () =>
    (await h.api('GET', `${base}/tools?limit=100`, h.owner)).json.items.find(
      (item: Payload) => item.name === 'whoami',
    ) as Payload;
  const edit = async (client: string, description: string) => {
    const edited = await h.api('PUT', `${base}/operations/whoami`, await as(client), {
      method: 'GET',
      path: '/whoami',
      risk: 'read',
      description,
    });
    expect(edited.status, JSON.stringify(edited.json)).toBe(200);
  };
  const retarget = async (client: string, tenant: string) => {
    const moved = await h.api('PATCH', `${base}/environments/${h.environmentId}`, await as(client), {
      variables: { tenant },
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
  };
  const approve = async (client: string) => {
    const { fingerprint } = await tool();
    const answer = await h.api('PATCH', `${base}/tools/whoami`, await as(client), { approve: true, fingerprint });
    return answer.status === 200 ? 'approved' : `${answer.status} ${answer.json.error}`;
  };
  const recorded = () =>
    h.db
      .prepare(
        "SELECT edited_by_client AS last, unreviewed_editors AS earlier FROM api_operations WHERE name = 'whoami'",
      )
      .first<{ last: string; earlier: string | null }>();
  return { ...h, base, tool, edit, retarget, approve, recorded };
}

const REFUSED = '403 separation_of_duties';

describe('API Vault review: every editor since the last approval', () => {
  it('refuses an earlier editor after another client edited, until someone else approved', async () => {
    const h = await setup();
    await h.edit('first', 'Changed by the first');
    await h.edit('second', 'Changed by the second');
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('second')).toBe(REFUSED);
    expect((await h.tool()).state).toBe('quarantined');
    expect(await h.approve('third')).toBe('approved');
    expect(await h.recorded()).toEqual({ last: 'second', earlier: null });

    // That approval covered both changes: only the next ones count.
    await h.edit('third', 'Changed by the third');
    expect(await h.approve('third')).toBe(REFUSED);
    expect(await h.approve('first')).toBe('approved');
    const refusals = (await auditRows(h, 'gateway.tool.update')).filter((row) => row.outcome === 'denied');
    expect(refusals).toHaveLength(3);
  });

  it('counts a change of the environment, and names each editor once', async () => {
    const h = await setup();
    await h.edit('first', 'Changed by the first');
    await h.retarget('second', 'one');
    await h.retarget('first', 'two');
    await h.retarget('second', 'three');
    expect(await h.recorded()).toEqual({ last: 'second', earlier: '["[\\"owner-1\\",\\"first\\"]"]' });
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('second')).toBe(REFUSED);
    expect(await h.approve('third')).toBe('approved');
  });

  it('lets the person review in the console what another of their clients changed, whichever edited last', async () => {
    const h = await setup({ withConsole: true });
    await h.edit('agent', 'Changed by the agent');
    await h.edit(CONSOLE, 'Corrected in the console');
    expect(await h.approve('agent')).toBe(REFUSED);
    expect(await h.approve(CONSOLE)).toBe('approved');

    await h.edit(CONSOLE, 'Changed in the console');
    await h.edit('agent', 'Changed by the agent after it');
    expect(await h.approve('agent')).toBe(REFUSED);
    expect(await h.approve(CONSOLE)).toBe('approved');

    // A change made in the console alone still needs another client.
    await h.edit(CONSOLE, 'Changed in the console only');
    expect(await h.approve(CONSOLE)).toBe(REFUSED);
    expect(await h.approve('agent')).toBe('approved');
  });

  it('refuses a workspace approver who edited before another member did', async () => {
    const h = await setup();
    const ws = await sharedWorkspace(h);
    for (const [subject, roles] of [
      ['dana', ['editor', 'approver']],
      ['evan', ['editor']],
    ] as const) {
      const added = await h.api('POST', `/api-workspaces/${ws.id}/members`, h.owner, { subject, roles });
      expect(added.status).toBe(201);
    }
    const change = async (subject: string) => {
      const edited = await h.api('PUT', `${ws.base}/operations/whoami`, await h.manage(subject), {
        method: 'GET',
        path: '/whoami',
        risk: 'read',
        description: `Changed by ${subject}`,
      });
      expect(edited.status, JSON.stringify(edited.json)).toBe(200);
    };
    const decide = async (subject: string) =>
      h.api('POST', `${ws.base}/operations/whoami/approve`, await h.manage(subject), {
        fingerprint: (await h.tool()).fingerprint,
      });
    await change('dana');
    await change('evan');
    expect((await decide('dana')).json.error).toBe('separation_of_duties');
    expect((await decide('carol')).status).toBe(200);
    expect((await h.recorded())?.earlier).toBeNull();
  });

  it('treats only operations with a current approval as reviewed when it upgrades', async () => {
    const db = openNodeSqlite();
    const migration = MIGRATIONS.find((entry) => entry.id === '0070_operation_unreviewed_editors');
    await ensureSchema(db);
    for (const [name, approved] of [
      ['reviewed', 'f'],
      ['stale', 'older'],
      ['never', null],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO api_operations (owner, connection_id, name, definition, created_at, updated_at,
             edited_by_subject, edited_by_client) VALUES ('o', 'c', ?, '{}', 0, 0, 'o', 'client')`,
        )
        .bind(name)
        .run();
      await db
        .prepare(
          `INSERT INTO catalog_tools (owner, connection_id, name, revision, input_schema, fingerprint,
             approved_fingerprint, risk, state, discovered_at) VALUES ('o', 'c', ?, 1, '{}', 'f', ?, 'read', 'enabled', 0)`,
        )
        .bind(name, approved)
        .run();
    }
    for (const sql of migration?.after ?? []) await db.prepare(sql).run();
    const { results } = await db.prepare('SELECT name, unreviewed_editors AS earlier FROM api_operations').all();
    expect(Object.fromEntries(results.map((row) => [row.name, row.earlier]))).toEqual({
      reviewed: null,
      stale: '[]',
      never: '[]',
    });
  });
});
