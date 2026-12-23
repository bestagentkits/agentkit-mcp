import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditLog } from '../../src/apivault/edit-log.js';
import { validateOperation } from '../../src/apivault/model.js';
import { createApiVaultStore } from '../../src/apivault/store.js';
import { HOLD_MARKERS } from '../../src/catalog/catalog-model.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import { REST_BASE_URL } from '../upstream/fake-rest.js';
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
  let beforeBatch: (() => Promise<unknown>) | null = null;
  const h = await sharingSetup({
    wrapDb: (db: SqlDatabase) => ({
      prepare: (sql) => db.prepare(sql),
      batch: async (statements: SqlStatement[]) => {
        const hook = beforeBatch;
        beforeBatch = null;
        await hook?.();
        return db.batch(statements);
      },
    }),
    credential: { type: 'none' },
    env: { ...SHARING_ON, ...(withConsole ? { CONSOLE_ENABLED: 'true', CONSOLE_OAUTH_CLIENT_ID: CONSOLE } : {}) },
  });
  const base = `/connections/${h.connectionId}`;
  const as = (client: string) => h.token('mcp:manage', 'owner-1', client);
  const tool = async (name = 'whoami') =>
    (await h.api('GET', `${base}/tools?limit=100`, h.owner)).json.items.find(
      (item: Payload) => item.name === name,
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
  const approve = async (client: string, name = 'whoami') => {
    const { fingerprint } = await tool(name);
    const answer = await h.api('PATCH', `${base}/tools/${name}`, await as(client), { approve: true, fingerprint });
    return answer.status === 200 ? 'approved' : `${answer.status} ${answer.json.error}`;
  };
  const environment = async (client: string, name: string, tenant: string) => {
    const added = await h.api('POST', `${base}/environments`, await as(client), {
      name,
      baseUrl: REST_BASE_URL,
      variables: { tenant },
    });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    return added.json.environment.id as string;
  };
  const activate = async (client: string, id: string) => {
    const done = await h.api('PATCH', `${base}/environments/${id}`, await as(client), { active: true });
    expect(done.status, JSON.stringify(done.json)).toBe(200);
  };
  /** An edit whose catalog rebuild never ran: stored, and logged, but not shown yet. */
  const editWithoutRebuild = (client: string, description: string) =>
    h.db.batch(
      createApiVaultStore(h.db).replaceOperation(
        'owner-1',
        h.connectionId,
        validateOperation({ name: 'whoami', method: 'GET', path: '/whoami', risk: 'read', description }),
        { subject: 'owner-1', clientId: client },
      ),
    );
  const onNextBatch = (hook: () => Promise<unknown>) => {
    beforeBatch = hook;
  };
  return { ...h, base, as, tool, edit, retarget, approve, environment, activate, editWithoutRebuild, onNextBatch };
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

    // That approval covered both changes: only the next ones count.
    await h.edit('third', 'Changed by the third');
    expect(await h.approve('third')).toBe(REFUSED);
    expect(await h.approve('first')).toBe('approved');
    const refusals = (await auditRows(h, 'gateway.tool.update')).filter((row) => row.outcome === 'denied');
    expect(refusals).toHaveLength(3);
  });

  it('counts a change of the environment', async () => {
    const h = await setup();
    await h.edit('first', 'Changed by the first');
    await h.retarget('second', 'one');
    await h.retarget('first', 'two');
    await h.retarget('second', 'three');
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('second')).toBe(REFUSED);
    expect(await h.approve('third')).toBe('approved');
  });

  it('covers only what the approved definition holds', async () => {
    const h = await setup();
    await h.edit('second', 'Changed by the second');
    await h.editWithoutRebuild('first', 'Changed by the first');
    // The catalog still shows the second client's text: approving that must not settle the first's.
    expect(await h.approve('third')).toBe('409 fingerprint_mismatch');
    expect((await h.tool()).description).toContain('Changed by the first');
    await h.edit('second', 'Changed again by the second');
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('third')).toBe('approved');
  });

  it('refuses an approval an edit lands in, whoever made that edit', async () => {
    const h = await setup();
    await h.edit('first', 'Changed by the first');
    h.onNextBatch(() => h.editWithoutRebuild('second', 'Changed meanwhile'));
    expect(await h.approve('third')).toBe('409 fingerprint_mismatch');
    // Asked again, the catalog catches up with that edit, so the next review is of what is stored.
    expect(await h.approve('third')).toBe('409 fingerprint_mismatch');
    h.onNextBatch(() => h.editWithoutRebuild('third', 'Changed by the approver meanwhile'));
    expect(await h.approve('third')).toBe(REFUSED);
    expect((await h.tool()).state).toBe('quarantined');
  });

  it('keeps the editors of an operation that is deleted and added or rolled back', async () => {
    const h = await setup();
    const body = { name: 'whoami', method: 'GET', path: '/whoami', risk: 'read', description: 'Changed by the first' };
    const operation = `${h.base}/operations/whoami`;
    await h.edit('first', body.description);
    expect((await h.api('DELETE', operation, await h.as('second'))).status).toBe(204);
    expect((await h.api('POST', `${h.base}/operations`, await h.as('second'), body)).status).toBe(201);
    expect(await h.approve('first')).toBe(REFUSED);

    // Approved since, then replaced and approved again: going back brings the first's text back.
    const written = (await h.api('GET', `${h.base}/versions`, h.owner)).json.items[0].version as number;
    expect(await h.approve('third')).toBe('approved');
    await h.edit('second', 'Changed by the second');
    expect(await h.approve('third')).toBe('approved');
    const back = await h.api('POST', `${h.base}/versions/${written}/rollback`, await h.as('second'), {});
    expect(back.status, JSON.stringify(back.json)).toBe(200);
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('third')).toBe('approved');
  });

  it('counts who changed the active environment for an operation added later', async () => {
    const h = await setup();
    await h.retarget('first', 'one');
    const added = await h.api('POST', `${h.base}/operations`, await h.as('second'), {
      name: 'late',
      method: 'GET',
      path: '/whoami',
      risk: 'read',
    });
    expect(added.status).toBe(201);
    expect(await h.approve('first', 'late')).toBe(REFUSED);
    expect(await h.approve('third', 'late')).toBe('approved');
  });

  it('counts who made or changed an environment once it is active, not before', async () => {
    const h = await setup();
    const id = await h.environment('first', 'staging', 'one');
    const moved = await h.api('PATCH', `${h.base}/environments/${id}`, await h.as('second'), {
      variables: { tenant: 'two' },
    });
    expect(moved.status).toBe(200);
    // Another environment is active, so this approval says nothing about staging.
    await h.edit('third', 'Changed by the third');
    expect(await h.approve('first')).toBe('approved');
    await h.activate('third', id);
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('second')).toBe(REFUSED);
    expect(await h.approve('third')).toBe(REFUSED);
    expect(await h.approve('fourth')).toBe('approved');
  });

  it('leaves the other operations alone when an import adds one', async () => {
    const h = await setup();
    await h.edit(CONSOLE, 'Changed in the console');
    const document = `curl ${REST_BASE_URL}/users/42`;
    const agent = await h.as('agent');
    const preview = await h.api('POST', `${h.base}/import/preview`, agent, { format: 'curl', document });
    const applied = await h.api('POST', `${h.base}/import/apply`, agent, {
      format: 'curl',
      document,
      digest: preview.json.digest,
    });
    expect(applied.json.changed, JSON.stringify(applied.json)).toBe(true);
    expect(await h.approve('agent')).toBe('approved');
  });

  it('does not count a key replaced in place, which no approval covers', async () => {
    const h = await setup();
    const path = `${h.base}/environments/${h.environmentId}/credential`;
    const key = (value: string) => ({ credential: { type: 'bearer', token: `synthetic-${value}` } });
    expect((await h.api('PUT', path, await h.as('first'), key('one'))).status).toBe(200);
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('second')).toBe('approved');
    expect((await h.api('PUT', path, await h.as('third'), key('two'))).status).toBe(200);
    await h.edit('second', 'Changed by the second');
    expect(await h.approve('third')).toBe('approved');
  });

  it('keeps the last editor from lifting a hold on what someone else approved', async () => {
    const h = await setup();
    await h.edit('first', 'Changed by the first');
    await h.edit('second', 'Changed by the second');
    expect(await h.approve('third')).toBe('approved');
    const held = await h.api('PATCH', `${h.base}/tools/whoami`, h.owner, { quarantine: true });
    expect(held.status).toBe(200);
    expect(await h.approve('second')).toBe(REFUSED);
    expect(await h.approve('third')).toBe('approved');
  });

  it('lets anyone but the last editor lift a hold, whichever part they changed', async () => {
    const h = await setup();
    await h.retarget('first', 'one');
    await h.edit('second', 'Changed by the second');
    expect(await h.approve('third')).toBe('approved');
    expect((await h.api('PATCH', `${h.base}/tools/whoami`, h.owner, { quarantine: true })).status).toBe(200);
    expect(await h.approve('second')).toBe(REFUSED);
    expect(await h.approve('first')).toBe('approved');
  });

  it('counts a change of the shared credential again in an environment it was not approved for', async () => {
    const h = await setup();
    const id = await h.environment('second', 'staging', 'one');
    const changed = await h.api('PATCH', h.base, await h.as('first'), {
      credential: { type: 'bearer', token: 'synthetic-one' },
    });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('third')).toBe('approved');
    await h.activate('fourth', id);
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('third')).toBe('approved');
    // Back in the first environment, that approval of the credential still stands.
    await h.activate('fourth', h.environmentId);
    expect(await h.approve('first')).toBe('approved');
  });

  it('does not count a write that changes nothing', async () => {
    const h = await setup();
    await h.retarget('first', 'one');
    await h.edit('first', 'Changed by the first');
    await h.retarget('second', 'one');
    await h.edit('second', 'Changed by the first');
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('second')).toBe('approved');
  });

  it('keeps a secret unreviewed while the approved fingerprint does not show it', async () => {
    const h = await setup();
    const edits = createEditLog(h.db);
    const of = (client: string) => ({ subject: 'owner-1', clientId: client });
    await h.edit('third', 'Changed by the third');
    await h.db.batch(edits.record('owner-1', h.connectionId, of('second'), ['key:default', 'credential']));
    const { fingerprint } = await h.tool();
    await h.db
      .prepare('UPDATE catalog_tools SET approved_fingerprint = fingerprint WHERE connection_id = ?')
      .bind(h.connectionId)
      .run();
    const review = async (showsCredential: boolean) => {
      const head = await edits.head('owner-1', h.connectionId);
      const reviewed = { head, fingerprint: fingerprint as string, showsCredential };
      await edits.approval('owner-1', h.connectionId, 'whoami', of('fourth'), reviewed).afterApprove.run();
      return Promise.all(
        ['second', 'third'].map((client) => edits.mayApprove('owner-1', h.connectionId, 'whoami', of(client))),
      );
    };
    expect(await review(false)).toEqual([false, true]);
    expect(await review(true)).toEqual([true, true]);
  });

  it('leaves the credential out while a device adds its own', async () => {
    const h = await setup();
    const edits = createEditLog(h.db);
    const second = { subject: 'owner-1', clientId: 'second' };
    const may = () => edits.mayApprove('owner-1', h.connectionId, 'whoami', second);
    await h.db.batch(edits.record('owner-1', h.connectionId, second, ['key:default', 'credential']));
    expect(await may()).toBe(false);
    await h.db
      .prepare(
        `INSERT INTO api_connection_routes (owner, connection_id, runtime, device_id, secret_scope, environments, updated_at)
         VALUES ('owner-1', ?, 'device', 'd', 'user', '{}', 0)`,
      )
      .bind(h.connectionId)
      .run();
    expect(await may()).toBe(true);
    // Without the route it is sent again, and nobody has reviewed it.
    await h.db.prepare('DELETE FROM api_connection_routes').run();
    expect(await may()).toBe(false);
  });

  it('settles a key that was removed', async () => {
    const h = await setup();
    const path = `${h.base}/environments/${h.environmentId}/credential`;
    const key = { credential: { type: 'bearer', token: 'synthetic-one' } };
    expect((await h.api('PUT', path, await h.as('first'), key)).status).toBe(200);
    expect((await h.api('DELETE', path, await h.as('first'))).status).toBeLessThan(300);
    expect(await h.approve('first')).toBe(REFUSED);
    expect(await h.approve('second')).toBe('approved');
    await h.edit('second', 'Changed by the second');
    expect(await h.approve('first')).toBe('approved');
  });

  it('forgets the last editor of a hold once there is something newer to review', async () => {
    const h = await setup();
    const hold = async () =>
      expect((await h.api('PATCH', `${h.base}/tools/whoami`, h.owner, { quarantine: true })).status).toBe(200);
    await h.edit('first', 'Changed by the first');
    expect(await h.approve('second')).toBe('approved');
    await h.edit('second', 'Changed by the second');
    await hold();
    expect(await h.approve('second')).toBe(REFUSED);
    expect(await h.approve('first')).toBe('approved');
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
    // Nor does a hold open it: no other client has a change waiting.
    expect((await h.api('PATCH', `${h.base}/tools/whoami`, h.owner, { quarantine: true })).status).toBe(200);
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
  });

  it('treats only operations with a current approval as reviewed when it upgrades', async () => {
    const db = openNodeSqlite();
    const migration = MIGRATIONS.find((entry) => entry.id === '0070_api_edit_log');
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
    for (const sql of migration?.statements ?? []) await db.prepare(sql).run();
    const edits = createEditLog(db);
    const me = { subject: 'o', clientId: 'client' };
    const allowed = await Promise.all(
      ['reviewed', 'stale', 'never'].map((name) => edits.mayApprove('o', 'c', name, me)),
    );
    expect(allowed).toEqual([true, false, false]);
    // A hold put on it later still keeps its last editor out.
    await db
      .prepare("UPDATE catalog_tools SET approved_fingerprint = ? WHERE name = 'reviewed'")
      .bind(HOLD_MARKERS.tool)
      .run();
    expect(await edits.mayApprove('o', 'c', 'reviewed', me)).toBe(false);
  });
});
