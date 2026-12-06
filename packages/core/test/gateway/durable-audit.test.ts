import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_EMA_POLICIES_PER_ORG } from '../../src/enterprise/ema-model.js';
import type { SqlDatabase, SqlStatement } from '../../src/store/sql.js';
import { auditRows, CREDENTIAL, createGatewayHarness } from './gateway-harness.js';

/**
 * Access changes commit with their audit row or not at all, on node:sqlite: with the row's insert
 * failing, each change is refused with 503 audit_unavailable and leaves the state as it was; once
 * storage recovers, the same request succeeds with its usual status and exactly one row, and a
 * change that does not apply records nothing.
 */

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

const MANAGE = 'mcp:manage';

afterEach(() => vi.restoreAllMocks());

/** Make inserting an audit row of `action` fail, as a storage outage on that table would. */
async function breakAudit(h: Harness, action: string) {
  await h.db
    .prepare(
      `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
       WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
    )
    .run();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
}

const repairAudit = (h: Harness) => h.db.prepare('DROP TRIGGER fail_audit').run();

function expectRefused(response: { status: number; json: { error?: string; message?: string } }) {
  expect(response.status).toBe(503);
  expect(response.json.error).toBe('audit_unavailable');
  expect(response.json.message).toContain('nothing was applied');
}

/** Runs `race.run` just before the app commits a batch with a statement starting with `prefix`. */
function raceBefore(prefix: string) {
  const race = { armed: false, run: async () => {} };
  const wrapDb = (db: SqlDatabase): SqlDatabase => ({
    prepare: (sql) => db.prepare(sql),
    batch: async (statements) => {
      const hit = statements.some((statement) =>
        String((statement as SqlStatement & { sql?: string }).sql).startsWith(prefix),
      );
      if (race.armed && hit) {
        race.armed = false;
        await race.run();
      }
      return db.batch(statements);
    },
  });
  return { race, wrapDb };
}

async function managedConnection(wrapDb?: (db: SqlDatabase) => SqlDatabase) {
  const h = await createGatewayHarness({}, {}, { content: { calls: [] }, ...(wrapDb ? { wrapDb } : {}) });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  return { h, manager, id: added.json.connection.id as string };
}

describe('durable audit for tool and connection access changes', () => {
  it('enables, disables and approves a tool only together with its audit row', async () => {
    const { h, manager, id } = await managedConnection();
    const enabled = async () =>
      (
        await h.db
          .prepare("SELECT enabled FROM catalog_tools WHERE connection_id = ? AND name = 'echo'")
          .bind(id)
          .first<{ enabled: number }>()
      )?.enabled;
    await breakAudit(h, 'gateway.tool.update');
    expectRefused(await h.api('PATCH', `/connections/${id}/tools/echo`, manager, { enabled: false }));
    expect(await enabled()).toBe(1);
    await repairAudit(h);

    const disabled = await h.api('PATCH', `/connections/${id}/tools/echo`, manager, { enabled: false });
    expect(disabled.status).toBe(200);
    expect(await enabled()).toBe(0);
    expect(await auditRows(h, 'gateway.tool.update')).toEqual([
      {
        outcome: 'success',
        target: `${id}/echo`,
        detail: { approved: false, enabled: false, fingerprint: disabled.json.tool.fingerprint },
      },
    ]);
    // An unknown tool changes nothing and records no success.
    expect((await h.api('PATCH', `/connections/${id}/tools/nope`, manager, { enabled: true })).status).toBe(404);
    expect(await auditRows(h, 'gateway.tool.update')).toHaveLength(1);
  });

  it('changes neither the flag nor the approval of a tool a refresh changed before the commit', async () => {
    const { race, wrapDb } = raceBefore('UPDATE catalog_tools SET');
    const { h, manager, id } = await managedConnection(wrapDb);
    const row = () =>
      h.db
        .prepare(
          "SELECT enabled, fingerprint, approved_fingerprint FROM catalog_tools WHERE connection_id = ? AND name = 'echo'",
        )
        .bind(id)
        .first<{ enabled: number; fingerprint: string; approved_fingerprint: string | null }>();
    const before = await row();
    race.armed = true;
    race.run = async () => {
      await h.db
        .prepare("UPDATE catalog_tools SET fingerprint = 'sha256:changed' WHERE connection_id = ? AND name = 'echo'")
        .bind(id)
        .run();
    };
    const patched = await h.api('PATCH', `/connections/${id}/tools/echo`, manager, {
      enabled: false,
      approve: true,
      fingerprint: before?.fingerprint,
    });
    expect(race.armed).toBe(false);
    expect(patched).toMatchObject({ status: 409, json: { error: 'fingerprint_mismatch' } });
    expect(await row()).toEqual({ ...before, fingerprint: 'sha256:changed' });
    expect(await auditRows(h, 'gateway.tool.update')).toEqual([]);
  });

  it('updates a connection only together with its audit row', async () => {
    const { h, manager, id } = await managedConnection();
    const enabledFlag = async () => (await h.api('GET', `/connections/${id}`, manager)).json.connection.enabled;
    await breakAudit(h, 'gateway.connection.update');
    expectRefused(await h.api('PATCH', `/connections/${id}`, manager, { enabled: false, autoApproveContent: true }));
    expect(await enabledFlag()).toBe(true);
    const pending = await h.db
      .prepare('SELECT COUNT(*) AS n FROM catalog_items WHERE connection_id = ? AND approved_fingerprint IS NULL')
      .bind(id)
      .first<{ n: number }>();
    expect(pending?.n).toBeGreaterThan(0);
    await repairAudit(h);

    const updated = await h.api('PATCH', `/connections/${id}`, manager, { enabled: false, autoApproveContent: true });
    expect(updated.status).toBe(200);
    expect(updated.json.connection.enabled).toBe(false);
    expect(await auditRows(h, 'gateway.connection.update')).toEqual([
      {
        outcome: 'success',
        target: id,
        detail: { enabled: false, autoApproveContent: true, approvedPendingItems: pending?.n },
      },
    ]);
  });

  it('replaces a credential only together with its audit row', async () => {
    const { h, manager, id } = await managedConnection();
    const stored = async () =>
      (
        await h.db
          .prepare('SELECT ciphertext FROM upstream_credentials WHERE connection_id = ?')
          .bind(id)
          .first<{ ciphertext: string }>()
      )?.ciphertext;
    const before = await stored();
    await breakAudit(h, 'gateway.connection.update');
    // The same synthetic key, sealed again, so the connection keeps working.
    const credential = CREDENTIAL;
    expectRefused(await h.api('PATCH', `/connections/${id}`, manager, { credential }));
    expect(await stored()).toBe(before);
    await repairAudit(h);
    expect((await h.api('PATCH', `/connections/${id}`, manager, { credential })).status).toBe(200);
    expect(await stored()).not.toBe(before);
    expect((await auditRows(h, 'gateway.connection.update')).map((row) => row.detail)).toEqual([
      { authReplaced: true, authType: 'api_key' },
    ]);
  });

  it('stores no credential for a connection deleted before the replacement commits', async () => {
    const { race, wrapDb } = raceBefore('INSERT INTO upstream_credentials');
    const { h, manager, id } = await managedConnection(wrapDb);
    race.armed = true;
    // The connection and its credential are deleted between the route's read and its batch.
    race.run = async () => {
      await h.db.prepare('DELETE FROM upstream_credentials WHERE connection_id = ?').bind(id).run();
      await h.db.prepare('DELETE FROM upstream_connections WHERE id = ?').bind(id).run();
    };
    const patched = await h.api('PATCH', `/connections/${id}`, manager, { credential: CREDENTIAL });
    expect(race.armed).toBe(false);
    expect(patched.status).toBe(404);
    const left = await h.db
      .prepare('SELECT COUNT(*) AS n FROM upstream_credentials WHERE connection_id = ?')
      .bind(id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    // Refused as an unknown connection is: recorded as denied, never as a success.
    expect((await auditRows(h, 'gateway.connection.update')).map((row) => row.outcome)).toEqual(['denied']);
  });

  it('removes a connection only together with its audit row', async () => {
    const { h, manager, id } = await managedConnection();
    await breakAudit(h, 'gateway.connection.remove');
    expectRefused(await h.api('DELETE', `/connections/${id}`, manager));
    expect((await h.api('GET', `/connections/${id}`, manager)).status).toBe(200);
    await repairAudit(h);
    expect((await h.api('DELETE', `/connections/${id}`, manager)).status).toBe(204);
    expect((await h.api('DELETE', `/connections/${id}`, manager)).status).toBe(404);
    expect(await auditRows(h, 'gateway.connection.remove')).toEqual([{ outcome: 'success', target: id, detail: {} }]);
  });
});

describe('durable audit for catalog approvals', () => {
  it('approves a prompt only together with its audit row', async () => {
    const { h, manager, id } = await managedConnection();
    const item = (await h.api('GET', '/prompts', manager)).json.items.find(
      (candidate: { key: string }) => candidate.key === 'summarize',
    );
    const approved = async () =>
      (
        await h.db
          .prepare("SELECT approved_fingerprint FROM catalog_items WHERE connection_id = ? AND item_key = 'summarize'")
          .bind(id)
          .first<{ approved_fingerprint: string | null }>()
      )?.approved_fingerprint;
    const body = { connectionId: id, name: 'summarize', fingerprint: item.fingerprint };
    await breakAudit(h, 'gateway.catalog_item.approve');
    expectRefused(await h.api('POST', '/prompts/approve', manager, body));
    expect(await approved()).toBeNull();
    await repairAudit(h);
    expect((await h.api('POST', '/prompts/approve', manager, body)).status).toBe(200);
    expect(await approved()).toBe(item.fingerprint);
    expect(await auditRows(h, 'gateway.catalog_item.approve')).toEqual([
      {
        outcome: 'success',
        target: id,
        detail: { kind: 'prompt', item: 'summarize', fingerprint: item.fingerprint, state: 'active' },
      },
    ]);
  });
});

describe('durable audit for enterprise policy changes', () => {
  it('creates, updates and deletes a role policy only together with its audit row', async () => {
    const h = await createGatewayHarness({ EMA_ENABLED: 'true', EMA_ADMIN_SUBJECTS: 'admin-a' });
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const org = await h.api('POST', '/ema/orgs', admin, { name: 'acme' });
    expect(org.status).toBe(201);
    const orgId = org.json.org.id as string;
    const policies = async () => (await h.api('GET', `/ema/orgs/${orgId}`, admin)).json.policies as unknown[];
    const fields = { role: 'engineer', scopes: ['mcp:discover'], servers: ['https://upstream.test'] };

    await breakAudit(h, 'ema.policy.create');
    expectRefused(await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, fields));
    expect(await policies()).toEqual([]);
    await repairAudit(h);
    const created = await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, fields);
    expect(created.status).toBe(201);
    const policyId = created.json.policy.id as string;
    // A second policy for the role is refused as before and records no success.
    const taken = await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, fields);
    expect(taken).toMatchObject({ status: 409, json: { error: 'name_taken' } });

    await breakAudit(h, 'ema.policy.update');
    const patch = { scopes: ['mcp:discover', 'mcp:invoke'] };
    expectRefused(await h.api('PATCH', `/ema/orgs/${orgId}/policies/${policyId}`, admin, patch));
    expect(await policies()).toMatchObject([{ scopes: ['mcp:discover'] }]);
    await repairAudit(h);
    expect((await h.api('PATCH', `/ema/orgs/${orgId}/policies/${policyId}`, admin, patch)).status).toBe(200);

    await breakAudit(h, 'ema.policy.delete');
    expectRefused(await h.api('DELETE', `/ema/orgs/${orgId}/policies/${policyId}`, admin));
    expect(await policies()).toHaveLength(1);
    await repairAudit(h);
    expect((await h.api('DELETE', `/ema/orgs/${orgId}/policies/${policyId}`, admin)).status).toBe(200);
    expect((await h.api('DELETE', `/ema/orgs/${orgId}/policies/${policyId}`, admin)).status).toBe(404);

    const rows = async (action: string) => (await auditRows(h, action)).map((row) => [row.outcome, row.detail]);
    expect(await rows('ema.policy.create')).toEqual([['success', { policy: policyId, role: 'engineer' }]]);
    expect(await rows('ema.policy.update')).toEqual([['success', { policy: policyId, role: 'engineer', revoked: 0 }]]);
    expect(await rows('ema.policy.delete')).toEqual([['success', { policy: policyId, revoked: 0 }]]);
  });

  it('answers limit_reached for a full organization even when the role is also taken', async () => {
    const h = await createGatewayHarness({ EMA_ENABLED: 'true', EMA_ADMIN_SUBJECTS: 'admin-a' });
    const admin = await h.token(MANAGE, 'admin-a', 'console');
    const orgId = (await h.api('POST', '/ema/orgs', admin, { name: 'acme' })).json.org.id as string;
    const fields = { role: 'engineer', scopes: ['mcp:discover'], servers: ['https://upstream.test'] };
    expect((await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, fields)).status).toBe(201);
    const insert = h.db.prepare(
      `INSERT INTO ema_policies (id, org_id, role, scopes, servers, profile, created_at, updated_at)
       VALUES (?, ?, ?, '[]', '[]', NULL, 0, 0)`,
    );
    for (let index = 1; index < MAX_EMA_POLICIES_PER_ORG - 1; index += 1) {
      await insert.bind(`policy-${index}`, orgId, `role-${index}`).run();
    }
    // One below the limit, a taken role is still `name_taken`.
    const taken = await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, fields);
    expect(taken).toMatchObject({ status: 409, json: { error: 'name_taken' } });
    await insert.bind('policy-last', orgId, 'role-last').run();
    const full = await h.api('POST', `/ema/orgs/${orgId}/policies`, admin, fields);
    expect(full).toMatchObject({ status: 409, json: { error: 'limit_reached' } });
    expect((await auditRows(h, 'ema.policy.create')).map((row) => row.outcome)).toEqual(['success']);
  });
});
