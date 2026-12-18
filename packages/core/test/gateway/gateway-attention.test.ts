import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import {
  auditRows,
  countingDatabase,
  createGatewayHarness,
  KEYRING,
  type Payload,
  payload,
} from './gateway-harness.js';

/** The health snapshot and Attention Inbox through the gateway's REST routes and MCP tools. */

const ON = { OBSERVABILITY_ENABLED: 'true' };
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ = 'observability:read';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

afterEach(() => vi.restoreAllMocks());

/** user-1 with one connection whose last upstream operation failed (a disconnect), as recorded. */
async function failingConnection(h: Harness, sub = 'user-1') {
  const added = await h.addConnection(await h.token(MANAGE, sub, 'console'));
  expect(added.status).toBe(201);
  const id = added.json.connection.id as string;
  await h.db
    .prepare(
      "UPDATE upstream_connections SET status = 'error', last_error_code = 'transport_error', last_error_at = ? WHERE id = ?",
    )
    .bind(Date.now(), id)
    .run();
  return id;
}

async function openIncident(h: Harness, sub = 'user-1') {
  const connectionId = await failingConnection(h, sub);
  const page = await h.api('GET', '/observability/incidents', await h.token(READ, sub));
  expect(page.status).toBe(200);
  expect(page.json.items).toHaveLength(1);
  return { connectionId, incident: page.json.items[0] as { id: string; status: string } };
}

describe('health snapshot and Attention Inbox', () => {
  it('answers the REST routes and the tools with the same data', async () => {
    const h = await createGatewayHarness(ON);
    const { incident } = await openIncident(h);
    const bearer = await h.token(READ);
    const client = await h.mcp(bearer);
    const tool = async (name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: args }));

    const listed = await h.api('GET', '/observability/incidents', bearer);
    expect(await tool('observability_list_incidents', {})).toEqual(listed.json);
    const one = await h.api('GET', `/observability/incidents/${incident.id}`, bearer);
    expect(one.json.incident).toMatchObject({ id: incident.id, rule: 'connection_failure', status: 'open' });
    expect(await tool('observability_get_incident', { id: incident.id })).toEqual(one.json);

    const snapshot = await h.api('GET', '/observability/health/snapshot', bearer);
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers.get('cache-control')).toBe('no-store');
    expect(snapshot.json).toMatchObject({
      liveness: { status: 'healthy' },
      readiness: { status: 'healthy' },
      functional: { status: 'failing', signals: { connections: { status: 'failing', count: 1 } } },
      attention: { open: 1, acknowledged: 0 },
    });
    const viaTool = await tool('observability_get_health_snapshot', {});
    // Each answer observes now, so only the times differ.
    const timeless = (value: unknown) => JSON.stringify(value, (key, v) => (key === 'observedAt' ? undefined : v));
    expect(timeless(viaTool.functional)).toEqual(timeless(snapshot.json.functional));
    expect(viaTool.attention).toEqual(snapshot.json.attention);
  });

  it('keeps another owner out of reads and changes', async () => {
    const h = await createGatewayHarness(ON);
    const { incident } = await openIncident(h);
    const other = await h.token(READ, 'user-2');
    expect((await h.api('GET', `/observability/incidents/${incident.id}`, other)).status).toBe(404);
    expect((await h.api('GET', '/observability/incidents', other)).json.items).toEqual([]);
    const otherManager = await h.token(MANAGE, 'user-2', 'console');
    const refused = await h.api('POST', `/observability/incidents/${incident.id}/acknowledge`, otherManager);
    expect(refused.status).toBe(404);
    expect(refused.json.error).toBe('not_found');
  });

  it('gates acknowledge and resolve as management changes, never on observability:read', async () => {
    const h = await createGatewayHarness(ON);
    const { incident } = await openIncident(h);
    const path = `/observability/incidents/${incident.id}/acknowledge`;

    const reader = await h.api('POST', path, await h.token(READ));
    expect(reader.status).toBe(403);
    expect(reader.json.error).toBe('insufficient_scope');
    expect(reader.headers.get('www-authenticate')).toContain(`scope="${MANAGE}"`);

    const invoker = await h.api('POST', path, await h.token(`${MANAGE} ${AGENT}`));
    expect(invoker.status).toBe(403);
    expect(invoker.json.error).toBe('separation_of_duties');

    const delegated = await h.issuer.sign({ sub: 'user-1', client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    const asDelegate = await h.api('POST', path, delegated);
    expect(asDelegate.status).toBe(403);
    expect(asDelegate.json.error).toBe('principal_not_allowed');
    expect((await auditRows(h, 'gateway.observability.incident.acknowledge')).map((row) => row.outcome)).toEqual([
      'denied',
    ]);

    const manager = await h.token(MANAGE, 'user-1', 'console');
    const acked = await h.api('POST', path, manager);
    expect(acked.status).toBe(200);
    expect(acked.json.incident.status).toBe('acknowledged');
    const again = await h.api('POST', path, manager);
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('invalid_transition');
    const resolved = await h.api('POST', `/observability/incidents/${incident.id}/resolve`, manager);
    expect(resolved.json.incident).toMatchObject({ status: 'resolved', resolution: 'manual' });
    expect(await auditRows(h, 'gateway.observability.incident.resolve')).toEqual([
      {
        outcome: 'success',
        target: incident.id,
        detail: { rule: 'connection_failure', from: 'acknowledged' },
      },
    ]);
    // The tools never change an incident.
    const tools = (await (await h.mcp(await h.token(`${READ} ${MANAGE}`))).listTools()).tools.map((t) => t.name);
    expect(tools.filter((name) => /acknowledge|resolve/.test(name))).toEqual([]);
  });

  it('refuses a change whose audit record cannot be stored, changing nothing', async () => {
    const h = await createGatewayHarness(ON);
    const { incident } = await openIncident(h);
    await h.db
      .prepare(
        `CREATE TRIGGER fail_incident_audit BEFORE INSERT ON audit_events
         WHEN NEW.action = 'gateway.observability.incident.acknowledge' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const refused = await h.api('POST', `/observability/incidents/${incident.id}/acknowledge`, manager);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('audit_unavailable');
    expect(refused.json.message).toContain('nothing was applied');
    const read = await h.api('GET', `/observability/incidents/${incident.id}`, await h.token(READ));
    expect(read.json.incident.status).toBe('open');

    await h.db.prepare('DROP TRIGGER fail_incident_audit').run();
    const acked = await h.api('POST', `/observability/incidents/${incident.id}/acknowledge`, manager);
    expect(acked.status).toBe(200);
  });

  it('answers observability_disabled for every route, the changes included, with the surface off', async () => {
    const h = await createGatewayHarness();
    for (const [method, path] of [
      ['GET', '/observability/health/snapshot'],
      ['GET', '/observability/incidents'],
      ['POST', '/observability/incidents/00000000-0000-4000-8000-000000000000/acknowledge'],
    ] as const) {
      const res = await h.api(method, path, await h.token(`${READ} ${MANAGE}`));
      expect(res.status, path).toBe(404);
      expect(res.json.error).toBe('observability_disabled');
    }
  });

  it('adds no query to the scheduled path', async () => {
    const h = await createGatewayHarness(ON);
    const { incident } = await openIncident(h);
    const { db, counter } = countingDatabase(h.db);
    const config = parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        MCP_EVENTS_ENABLED: 'true',
        ...ON,
      },
      { version: '0.0.0-test' },
    );
    await createGatewayModule().runScheduled(
      { config, db, audit: sqlAuditSink(db), authenticate: async () => new Response(null, { status: 401 }) },
      { now: Date.now() },
    );
    expect(counter.statements.length).toBeGreaterThan(0);
    const attention = (sql: string) => /attention_(incidents|rule_settings|pending)/.test(sql);
    expect(counter.statements.filter(attention)).toEqual([]);
    // Also on a fresh database, where the run only migrates: the table is created, never read.
    const fresh = countingDatabase(openNodeSqlite());
    await createGatewayModule().runScheduled(
      {
        config,
        db: fresh.db,
        audit: sqlAuditSink(fresh.db),
        authenticate: async () => new Response(null, { status: 401 }),
      },
      { now: Date.now() },
    );
    expect(fresh.counter.statements.filter((sql) => attention(sql) && !sql.startsWith('CREATE'))).toEqual([]);

    // With a delivery due, the existing delivery load reads the incident to check its subject is
    // still visible: inside that one query, so the run issues no query more than the events step's own.
    const scheduled = async () => {
      const run = countingDatabase(h.db);
      await createGatewayModule().runScheduled(
        {
          config,
          db: run.db,
          audit: sqlAuditSink(run.db),
          authenticate: async () => new Response(null, { status: 401 }),
        },
        { now: Date.now() },
      );
      return run.counter;
    };
    const idle = await scheduled();
    const at = Date.now();
    await h.db.batch([
      h.db
        .prepare(
          `INSERT INTO event_subscriptions (id, owner, created_by_client_id, url, types, status, key_id, iv, ciphertext, created_at, updated_at, verified_at)
           VALUES ('sub-1', 'user-1', 'console', 'https://hooks.example.com/x', '["attention.incident.opened"]', 'paused', 'k', 'iv', 'c', ?, ?, ?)`,
        )
        .bind(at, at, at),
      h.db
        .prepare(
          `INSERT INTO event_outbox (id, owner, type, version, subject, data, occurred_at, expires_at)
           VALUES ('evt_1', 'user-1', 'attention.incident.opened', 1, ?, ?, ?, ?)`,
        )
        .bind(
          `observability/incidents/${incident.id}`,
          JSON.stringify({ incidentId: incident.id }),
          at,
          at + 3_600_000,
        ),
      h.db
        .prepare(
          `INSERT INTO event_deliveries (id, event_id, subscription_id, owner, status, attempts, next_attempt_at, created_at, updated_at, expires_at)
           VALUES ('msg_1', 'evt_1', 'sub-1', 'user-1', 'pending', 0, ?, ?, ?, ?)`,
        )
        .bind(at - 1, at, at, at + 3_600_000),
    ]);
    const due = await scheduled();
    expect(due.statements.filter(attention)).toEqual([expect.stringMatching(/^SELECT d\.id, d\.event_id\b/)]);
    // The claim runs either way; a due delivery adds the load and one outcome batch, nothing else.
    expect(idle.statements.some((sql) => sql.startsWith('UPDATE event_deliveries SET lease_until'))).toBe(true);
    expect(due.calls - idle.calls).toBe(2);
    expect(await h.db.prepare("SELECT status FROM event_deliveries WHERE id = 'msg_1'").first()).toEqual({
      status: 'cancelled',
    });
  });

  it('reads rule settings on observability:read and changes them only as an audited management change', async () => {
    const h = await createGatewayHarness(ON);
    const reader = await h.token(READ);
    const listed = await h.api('GET', '/observability/attention/rules', reader);
    expect(listed.status).toBe(200);
    // With API Vault off, its two rules are not offered: neither listed, read nor changeable.
    expect(listed.json.items).toHaveLength(12);
    const rules = listed.json.items.map((item: Payload) => item.rule);
    expect(rules).not.toContain('api_error_rate');
    expect(rules).not.toContain('api_latency');
    const client = await h.mcp(reader);
    expect(payload(await client.callTool({ name: 'observability_list_attention_rules', arguments: {} }))).toEqual(
      listed.json,
    );
    expect((await h.api('GET', '/observability/attention/rules/api_latency', reader)).status).toBe(404);
    const offPatch = await h.api(
      'PATCH',
      '/observability/attention/rules/api_error_rate',
      await h.token(MANAGE, 'user-1', 'console'),
      {
        threshold: 30,
      },
    );
    expect(offPatch.status).toBe(404);
    const vault = await createGatewayHarness({ ...ON, API_VAULT_ENABLED: 'true' });
    const vaultRules = await vault.api('GET', '/observability/attention/rules', await vault.token(READ));
    expect(vaultRules.json.items).toHaveLength(14);
    expect((await vault.api('GET', '/observability/attention/rules/api_latency', await vault.token(READ))).status).toBe(
      200,
    );
    const path = '/observability/attention/rules/connection_failure';
    const body = { sustainMinutes: 15, severity: 'warning' };

    const byReader = await h.api('PATCH', path, reader, body);
    expect(byReader.status).toBe(403);
    expect(byReader.json.error).toBe('insufficient_scope');
    const byInvoker = await h.api('PATCH', path, await h.token(`${MANAGE} ${AGENT}`), body);
    expect(byInvoker.json.error).toBe('separation_of_duties');
    const delegated = await h.issuer.sign({ sub: 'user-1', client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    expect((await h.api('PATCH', path, delegated, body)).json.error).toBe('principal_not_allowed');

    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.api('PATCH', '/observability/attention/rules/nope', manager, body)).status).toBe(404);
    const invalid = await h.api('PATCH', '/observability/attention/rules/auth_stale', manager, { threshold: 2 });
    expect(invalid.status).toBe(400);
    expect(invalid.json.error).toBe('invalid_setting');
    expect((await h.api('PATCH', path, manager, {})).status).toBe(400);

    const changed = await h.api('PATCH', path, manager, body);
    expect(changed.status).toBe(200);
    expect(changed.json.rule).toMatchObject({ rule: 'connection_failure', sustainMinutes: 15, severity: 'warning' });
    const one = await h.api('GET', path, reader);
    expect(one.json.rule).toEqual(changed.json.rule);
    // Another owner keeps the defaults.
    const theirs = await h.api('GET', path, await h.token(READ, 'user-2'));
    expect(theirs.json.rule).toMatchObject({ sustainMinutes: 0, severity: null });
    expect((await auditRows(h, 'gateway.observability.attention_rule.update')).map((row) => row.outcome)).toEqual([
      'denied',
      'success',
    ]);
  });

  it('refuses a rule change whose audit record cannot be stored, changing nothing', async () => {
    const h = await createGatewayHarness(ON);
    const reader = await h.token(READ);
    expect((await h.api('GET', '/observability/attention/rules', reader)).status).toBe(200);
    await h.db
      .prepare(
        `CREATE TRIGGER fail_rule_audit BEFORE INSERT ON audit_events
         WHEN NEW.action = 'gateway.observability.attention_rule.update' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const refused = await h.api('PATCH', '/observability/attention/rules/job_failed', manager, { minSamples: 4 });
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('audit_unavailable');
    const read = await h.api('GET', '/observability/attention/rules/job_failed', reader);
    expect(read.json.rule.minSamples).toBe(1);
  });
});
