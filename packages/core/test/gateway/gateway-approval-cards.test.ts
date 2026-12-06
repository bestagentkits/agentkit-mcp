import { describe, expect, it } from 'vitest';
import { MAX_APPROVAL_CARDS } from '../../src/observability/approval-views.js';
import { auditRows, countRows, createGatewayHarness, payload } from './gateway-harness.js';

const ON = { OBSERVABILITY_ENABLED: 'true' };
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ = 'observability:read';
const SECRET_TEXT = 'do-not-show-this-argument';

/** user-1 with one connection and one pending approval for `fails`, requested by the client `agent`. */
async function setup() {
  const h = await createGatewayHarness(ON);
  const added = await h.addConnection(await h.token(MANAGE, 'user-1', 'console'));
  expect(added.status).toBe(201);
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const held = payload(
    await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'fails', arguments: { text: SECRET_TEXT } },
    }),
  );
  expect(held.status).toBe('approval_required');
  const reader = await h.mcp(await h.token(READ, 'user-1', 'person'));
  return { ...h, connectionId: added.json.connection.id as string, held, reader };
}

describe('approval cards', () => {
  it('show the exact target, impact, revision, expiry and the trusted approval page, never the arguments', async () => {
    const h = await setup();
    const listed = await h.reader.callTool({ name: 'observability_list_approvals', arguments: {} });
    expect(listed.isError).toBeFalsy();
    const page = payload(listed);
    expect(page).toMatchObject({ schema: 'diagnostics/v1', status: 'pending', nextOffset: null });
    expect(page.items).toHaveLength(1);
    const [requested] = await auditRows(h, 'gateway.tool.invoke');
    const card = page.items[0];
    expect(card).toMatchObject({
      id: h.held.approvalId,
      status: 'pending',
      target: { connectionId: h.connectionId, connectionName: 'upstream', tool: 'fails', toolTitle: null },
      binding: { argsDigest: requested?.detail.argsDigest },
      impact: { risk: 'unknown', state: expect.any(String) },
      revision: { current: 1, boundToCurrent: true },
      requesterClientId: 'agent',
      decidedAt: null,
      consumedAt: null,
      approvalUrl: h.held.approvalUrl,
    });
    expect(Date.parse(card.expiresAt)).toBeGreaterThan(Date.now());
    expect(JSON.stringify(listed)).not.toContain(SECRET_TEXT);

    const one = await h.reader.callTool({ name: 'observability_get_approval', arguments: { id: card.id } });
    expect(payload(one)).toEqual({ schema: 'diagnostics/v1', approval: card });

    // The REST twin answers the same cards.
    const bearer = await h.token(READ, 'user-1', 'person');
    const rest = await h.api('GET', '/observability/approvals', bearer);
    expect(rest.status).toBe(200);
    expect(rest.json).toEqual(page);
    const restOne = await h.api('GET', `/observability/approvals/${encodeURIComponent(card.id)}`, bearer);
    expect(restOne.json).toEqual({ schema: 'diagnostics/v1', approval: card });
  });

  it('decide nothing and write no audit record when read', async () => {
    const h = await setup();
    const audits = await countRows(h, 'SELECT COUNT(*) AS n FROM audit_events');
    for (let i = 0; i < 2; i++) {
      await h.reader.callTool({ name: 'observability_list_approvals', arguments: { status: 'all' } });
      await h.reader.callTool({ name: 'observability_get_approval', arguments: { id: h.held.approvalId } });
    }
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_events')).toBe(audits);
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'")).toBe(1);
  });

  it('say when the tool changed, the approval expired or it was decided', async () => {
    const h = await setup();
    await h.db
      .prepare("UPDATE catalog_tools SET fingerprint = 'sha256:changed', revision = 2 WHERE name = 'fails'")
      .run();
    let card = payload(await h.reader.callTool({ name: 'observability_list_approvals', arguments: {} })).items[0];
    expect(card.revision).toEqual({ current: 2, boundToCurrent: false });

    await h.db.prepare('UPDATE approvals SET expires_at = 1').run();
    const pending = payload(await h.reader.callTool({ name: 'observability_list_approvals', arguments: {} }));
    expect(pending.items).toEqual([]);
    card = payload(
      await h.reader.callTool({ name: 'observability_get_approval', arguments: { id: h.held.approvalId } }),
    ).approval;
    expect(card).toMatchObject({ status: 'expired', approvalUrl: null });
    const expired = payload(
      await h.reader.callTool({ name: 'observability_list_approvals', arguments: { status: 'expired' } }),
    );
    expect(expired.items.map((item: { id: string }) => item.id)).toEqual([h.held.approvalId]);

    // A removed tool keeps its card, without impact or revision.
    await h.db.prepare("DELETE FROM catalog_tools WHERE name = 'fails'").run();
    card = payload(
      await h.reader.callTool({ name: 'observability_get_approval', arguments: { id: h.held.approvalId } }),
    ).approval;
    expect(card.impact).toEqual({ risk: null, state: null, annotations: null });
    expect(card.revision).toEqual({ current: null, boundToCurrent: false });
  });

  it("answer another owner's approval like a missing one", async () => {
    const h = await setup();
    const other = await h.mcp(await h.token(READ, 'user-2', 'person'));
    expect(
      payload(await other.callTool({ name: 'observability_list_approvals', arguments: { status: 'all' } })).items,
    ).toEqual([]);
    const missing = await other.callTool({ name: 'observability_get_approval', arguments: { id: h.held.approvalId } });
    expect(missing.isError).toBe(true);
    expect(payload(missing).error.code).toBe('not_found');
    const rest = await h.api(
      'GET',
      `/observability/approvals/${encodeURIComponent(h.held.approvalId)}`,
      await h.token(READ, 'user-2'),
    );
    expect(rest.status).toBe(404);
  });

  it('need observability:read, which mcp:manage does not stand in for', async () => {
    const h = await setup();
    const manager = await h.mcp(await h.token(MANAGE, 'user-1', 'console'));
    const names = (await manager.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('observability_list_approvals');
    expect((await h.api('GET', '/observability/approvals', await h.token(MANAGE))).status).toBe(403);
  });

  it('refuse a page larger than the cap and filters they do not know', async () => {
    const h = await setup();
    const bearer = await h.token(READ, 'user-1', 'person');
    expect((await h.api('GET', `/observability/approvals?limit=${MAX_APPROVAL_CARDS + 1}`, bearer)).status).toBe(400);
    expect((await h.api('GET', '/observability/approvals?status=maybe', bearer)).status).toBe(400);
    expect((await h.api('GET', '/observability/approvals?approvalId=x', bearer)).status).toBe(400);
    const tooMany = await h.reader.callTool({
      name: 'observability_list_approvals',
      arguments: { limit: MAX_APPROVAL_CARDS + 1 },
    });
    expect(tooMany.isError).toBe(true);
  });
});
