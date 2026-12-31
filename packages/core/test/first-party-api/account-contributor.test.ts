import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_TOOL_NAMES, ACCOUNT_TOOL_SCOPES } from '../../src/modules/account/index.js';
import { CONTRIBUTOR_TOOL_NAMES, CONTRIBUTOR_TOOL_SCOPES } from '../../src/modules/contributor/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { ACCOUNT_SCOPES, ALL, CONTRIBUTOR_SCOPES, createAccountHarness, payload } from './account-harness.js';
import { ACCOUNT_AUDIENCE, CONTRIBUTOR_AUDIENCE, idsFor } from './fake-account-api.js';

const TOOL_SCOPES: Record<string, readonly string[]> = { ...ACCOUNT_TOOL_SCOPES, ...CONTRIBUTOR_TOOL_SCOPES };
const ALL_TOOLS = [...ACCOUNT_TOOL_NAMES, ...CONTRIBUTOR_TOOL_NAMES];
const firstParty = (name: string) => name.startsWith('account_') || name.startsWith('contributor_');
const U1 = idsFor('user-1');

describe('account and contributor modules: catalog', () => {
  it('lists every tool, with honest annotations, to a caller holding every scope', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token(ALL));
    const { tools } = await client.listTools();
    expect(
      tools
        .map((t) => t.name)
        .filter(firstParty)
        .sort(),
    ).toEqual([...ALL_TOOLS].sort());
    for (const t of tools.filter((t) => firstParty(t.name))) {
      const mutation = /_(create|rename|invite|remove|revoke|propose|submit|withdraw)_/.test(`${t.name}_`);
      expect(t.annotations?.readOnlyHint, t.name).toBe(!mutation);
      const destructive = /_(remove|revoke|withdraw)_/.test(`${t.name}_`);
      expect(t.annotations?.destructiveHint, t.name).toBe(destructive);
      const properties = Object.keys(t.inputSchema.properties ?? {});
      // No tool lets a caller name another account.
      expect(
        properties.some((p) => /^(userId|ownerId|viewAs)$/i.test(p)),
        t.name,
      ).toBe(false);
      if (destructive) expect(properties).toEqual(expect.arrayContaining(['confirmationToken', 'idempotencyKey']));
    }
  });

  it('lists each tool only to a caller holding every scope it needs', async () => {
    const h = await createAccountHarness();
    for (const scope of [...ACCOUNT_SCOPES, ...CONTRIBUTOR_SCOPES]) {
      const client = await h.mcp(await h.token(scope));
      const listed = (await client.listTools()).tools
        .map((t) => t.name)
        .filter(firstParty)
        .sort();
      const expected = ALL_TOOLS.filter((name) => TOOL_SCOPES[name]?.every((s) => s === scope)).sort();
      expect(listed, scope).toEqual(expected);
      await client.close();
    }
    const both = await h.mcp(await h.token('account:upgrades:write account:financial:read'));
    expect((await both.listTools()).tools.map((t) => t.name)).toContain('account_create_upgrade_quote');
  });

  it('shows no account or contributor tool without their scopes and makes no request', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('skills:read'));
    expect((await client.listTools()).tools.some((t) => firstParty(t.name))).toBe(false);
    expect(h.fake.state.counts).toEqual({ metadata: 0, token: 0, api: 0 });
  });

  it('stays off, and says why, without its audience', async () => {
    const h = await createAccountHarness({ env: { ACCOUNT_API_AUDIENCE: '', CONTRIBUTOR_API_AUDIENCE: '' } });
    const client = await h.mcp(await h.token(`${ALL} skills:read`));
    expect((await client.listTools()).tools.some((t) => firstParty(t.name))).toBe(false);
    const info = JSON.stringify(payload(await client.callTool({ name: 'server_info', arguments: {} })));
    expect(info).toContain('needs ACCOUNT_API_AUDIENCE');
    expect(info).toContain('needs CONTRIBUTOR_API_AUDIENCE');
  });
});

describe('account and contributor modules: authorization', () => {
  it('answers the HTTP scope challenge naming every scope the tool needs, before any exchange', async () => {
    const h = await createAccountHarness();
    const res = await h.raw(await h.token('account:read'), 'tools/call', {
      name: 'account_create_upgrade_quote',
      arguments: { sourceOrderId: U1.order },
    });
    expect(res.status).toBe(403);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('account:upgrades:write');
    expect(challenge).toContain('account:financial:read');
    const contributor = await h.raw(await h.token('contributor:read'), 'tools/call', {
      name: 'contributor_propose_mission',
      arguments: {},
    });
    expect(contributor.status).toBe(403);
    expect(contributor.headers.get('www-authenticate')).toContain('scope="contributor:write"');
    expect(h.fake.state.counts.token).toBe(0);
  });

  it('exchanges for exactly the scopes a call needs, for the API audience, and sends only the delegated token', async () => {
    const h = await createAccountHarness();
    const subject = await h.token('account:read account:teams:read');
    const client = await h.mcp(subject);
    const orders = payload(
      await client.callTool({ name: 'account_list_orders', arguments: { limit: 5, status: 'completed' } }),
    );
    expect(orders.items[0]).not.toHaveProperty('amount');
    expect(h.fake.state.exchanges[0]?.form).toMatchObject({
      scope: 'account:read',
      resource: ACCOUNT_AUDIENCE,
      subject_token: subject,
    });
    const request = h.fake.state.apiRequests[0];
    expect(request?.search).toBe('?limit=5&status=completed');
    expect(request?.authorization).toMatch(/^Bearer dlg-/);
    expect(request?.authorization).not.toContain(subject);
    await client.callTool({ name: 'account_list_teams', arguments: {} });
    expect(h.fake.state.exchanges[1]?.form.scope).toBe('account:teams:read');
  });

  it('adds account:financial:read to the exchange only when held, and returns the money the API returns', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:read account:financial:read contributor:read'));
    const order = payload(await client.callTool({ name: 'account_get_order', arguments: { orderId: U1.order } }));
    expect(order.amount).toEqual({ value: 9900, currency: 'USD', unit: 'minor' });
    expect(h.fake.state.exchanges[0]?.form.scope).toBe('account:financial:read account:read');
    const overview = payload(await client.callTool({ name: 'contributor_get_overview', arguments: {} }));
    expect(overview.benefits.commissionRatePercent).toBe(5);
    expect(h.fake.state.exchanges[1]?.form).toMatchObject({
      scope: 'account:financial:read contributor:read',
      resource: CONTRIBUTOR_AUDIENCE,
    });
    // An entitlement read never asks for the financial scope.
    await client.callTool({ name: 'account_get_entitlements', arguments: {} });
    expect(h.fake.state.exchanges[2]?.form.scope).toBe('account:read');
  });

  it('omits revenue without account:financial:read', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('contributor:read account:read'));
    const periods = payload(await client.callTool({ name: 'contributor_list_periods', arguments: {} }));
    expect(periods.items[0]).not.toHaveProperty('eligibleRevenue');
    const referrals = payload(await client.callTool({ name: 'account_get_referrals', arguments: {} }));
    expect(referrals.referral).not.toHaveProperty('earnings');
    expect(referrals.referral.tier).not.toHaveProperty('revenue');
  });

  it('keeps two tenants apart and never shares a delegated token between them', async () => {
    const h = await createAccountHarness();
    const alice = await h.mcp(await h.token('account:read', 'user-1', 'grant-a'));
    const bob = await h.mcp(await h.token('account:read', 'user-2', 'grant-b'));
    const a = payload(await alice.callTool({ name: 'account_get_overview', arguments: {} }));
    const b = payload(await bob.callTool({ name: 'account_get_overview', arguments: {} }));
    expect(a.account.name).toBe('user-1');
    expect(b.account.name).toBe('user-2');
    const [first, second] = h.fake.state.apiRequests;
    expect(first?.authorization).not.toBe(second?.authorization);
    const foreign = await bob.callTool({ name: 'account_get_order', arguments: { orderId: U1.order } });
    expect(foreign.isError).toBe(true);
    expect(payload(foreign).error).toMatchObject({ code: 'not_found', status: 404, apiCode: 'not_found' });
  });

  it('never forwards a userId or viewAs argument', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:read'));
    await client.callTool({ name: 'account_list_orders', arguments: { userId: 'user-2', viewAs: 'user-2' } });
    const request = h.fake.state.apiRequests[0];
    expect(request?.search).toBe('');
  });

  it('refuses an id that is not a UUID before any request', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:read account:security:manage'));
    for (const [name, args] of [
      ['account_get_order', { orderId: '../teams' }],
      ['account_revoke_device', { deviceId: '..' }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBe(true);
    }
    expect(h.fake.state.counts.token).toBe(0);
  });
});

describe('account and contributor modules: error mapping', () => {
  const cases: [number, Record<string, unknown>, Record<string, unknown>, Record<string, string>?][] = [
    [401, { code: 'not_authenticated', error: 'expired' }, { code: 'auth_required' }],
    [
      403,
      { code: 'insufficient_scope', error: 'needs scope', requiredScope: 'account:financial:read' },
      { code: 'insufficient_scope', scope: 'account:financial:read' },
    ],
    [403, { code: 'principal_not_supported', error: 'no' }, { code: 'forbidden', apiCode: 'principal_not_supported' }],
    // A refusal that names no scope is answered with the ones the tool needs.
    [
      403,
      { code: 'insufficient_scope', error: 'needs scope' },
      { code: 'insufficient_scope', scope: 'account:read', remediation: 'Sign in again and approve account:read.' },
    ],
    [404, { code: 'not_found', error: 'missing' }, { code: 'not_found' }],
    [404, { code: 'feature_disabled', error: 'pilot off' }, { code: 'feature_disabled' }],
    [409, { code: 'conflict', error: 'state changed' }, { code: 'conflict' }],
    [409, { code: 'confirmation_stale', error: 'stale' }, { code: 'confirmation_stale' }],
    [
      409,
      { code: 'idempotency_in_progress', error: 'running' },
      { code: 'conflict', retryable: true, retryAfterSeconds: 2 },
      { 'retry-after': '2' },
    ],
    [410, { code: 'upgrade_expired', error: 'expired' }, { code: 'expired', apiCode: 'upgrade_expired' }],
    [
      422,
      { code: 'source_not_eligible', error: 'cannot upgrade', issues: [{ path: 'sourceOrderId', message: 'x' }] },
      {
        code: 'refused',
        apiCode: 'source_not_eligible',
        details: { issues: [{ path: 'sourceOrderId', message: 'x' }] },
      },
    ],
    [
      429,
      { code: 'rate_limited', error: 'slow down' },
      { code: 'rate_limited', retryable: true, retryAfterSeconds: 30 },
      { 'retry-after': '30' },
    ],
    [500, { code: 'internal_error', error: 'boom' }, { code: 'upstream_unavailable', retryable: true }],
  ];

  it.each(cases)('maps HTTP %i to the typed envelope', async (status, body, expected, headers = {}) => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:read'));
    h.fake.state.nextApiResponse = () => Response.json(body, { status, headers });
    const result = await client.callTool({ name: 'account_get_overview', arguments: {} });
    expect(result.isError).toBe(true);
    const error = payload(result).error;
    expect(error).toMatchObject({ status, ...expected });
    expect(typeof error.remediation).toBe('string');
    expect(error.message).toContain(`The Account API answered HTTP ${status}`);
  });

  it('reports the disabled contributor pilot as feature_disabled', async () => {
    const h = await createAccountHarness();
    h.fake.state.pilot = false;
    const client = await h.mcp(await h.token('contributor:read'));
    const result = await client.callTool({ name: 'contributor_list_missions', arguments: {} });
    expect(payload(result).error).toMatchObject({ code: 'feature_disabled', status: 404 });
  });

  it('never follows a redirect and caps the response size', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:read'));
    h.fake.state.nextApiResponse = () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.test/' } });
    expect(payload(await client.callTool({ name: 'account_get_overview', arguments: {} })).error.code).toBe(
      'protocol_error',
    );
    h.fake.state.nextApiResponse = () => Response.json({ blob: 'x'.repeat(1024 * 1024 + 10) });
    expect(payload(await client.callTool({ name: 'account_get_overview', arguments: {} })).error.code).toBe(
      'too_large',
    );
  });
});

describe('account and contributor modules: confirmation and idempotency', () => {
  it('previews a revocation without changing anything, then commits it with the returned arguments', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:security:manage account:security:read'));
    const preview = payload(
      await client.callTool({ name: 'account_revoke_device', arguments: { deviceId: U1.device } }),
    );
    expect(preview).toMatchObject({ status: 'confirmation_required', impact: { reversible: false } });
    expect(preview.confirm.tool).toBe('account_revoke_device');
    expect(preview.confirm.arguments).toMatchObject({
      deviceId: U1.device,
      confirmationToken: preview.confirmationToken,
    });
    const previewRequest = h.fake.state.apiRequests.at(-1);
    expect(previewRequest).toMatchObject({
      method: 'POST',
      idempotencyKey: null,
      body: {},
      contentType: 'application/json',
    });
    expect(h.fake.state.executed).toEqual([]);

    const committed = payload(
      await client.callTool({ name: 'account_revoke_device', arguments: preview.confirm.arguments }),
    );
    expect(committed).toMatchObject({ status: 'revoked', target: 'device', id: U1.device });
    expect(committed.idempotency).toEqual({ key: preview.confirm.arguments.idempotencyKey, replayed: false });
    expect(h.fake.state.apiRequests.at(-1)?.idempotencyKey).toBe(preview.confirm.arguments.idempotencyKey);
    // A retry of the same confirmed call replays the stored result and revokes nothing again.
    const retried = payload(
      await client.callTool({ name: 'account_revoke_device', arguments: preview.confirm.arguments }),
    );
    expect(retried.idempotency.replayed).toBe(true);
    expect(h.fake.state.executed).toEqual(['revoke.device']);
    const devices = payload(await client.callTool({ name: 'account_list_devices', arguments: {} }));
    expect(devices.items).toEqual([]);
    const phases = h.audits.filter((a) => a.event.target === 'account_revoke_device').map((a) => a.event.detail?.phase);
    expect(phases).toEqual(['preview', 'commit', 'commit']);
  });

  it('refuses a stale or forged confirmation token', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('contributor:write'));
    const forged = await client.callTool({
      name: 'contributor_withdraw_publication',
      arguments: { publicationId: U1.publication, confirmationToken: 'cfm.forged' },
    });
    expect(payload(forged).error).toMatchObject({ code: 'confirmation_stale', status: 409 });
    expect(payload(forged).error.remediation).toContain('without confirmationToken');
    const preview = payload(
      await client.callTool({ name: 'contributor_withdraw_publication', arguments: { publicationId: U1.publication } }),
    );
    // The target changes after the preview (reviewed elsewhere): the old approval no longer acts.
    h.fake.tenant('user-1').publicationStatus = 'in_review';
    const stale = await client.callTool({
      name: 'contributor_withdraw_publication',
      arguments: preview.confirm.arguments,
    });
    expect(payload(stale).error.code).toBe('confirmation_stale');
    expect(h.fake.state.executed).toEqual([]);
  });

  it('binds a confirmed commit key to its target, not to the confirmation token, as the API does', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:security:manage'));
    const preview = payload(
      await client.callTool({ name: 'account_revoke_device', arguments: { deviceId: U1.device } }),
    );
    const { idempotencyKey } = preview.confirm.arguments;
    await client.callTool({ name: 'account_revoke_device', arguments: preview.confirm.arguments });
    // The same key and target with another token replays the stored result.
    const replay = payload(
      await client.callTool({
        name: 'account_revoke_device',
        arguments: { deviceId: U1.device, confirmationToken: 'cfm.another-token', idempotencyKey },
      }),
    );
    expect(replay).toMatchObject({ status: 'revoked', idempotency: { key: idempotencyKey, replayed: true } });
    // The same key for another target is a different request.
    const other = await client.callTool({
      name: 'account_revoke_device',
      arguments: { deviceId: idsFor('user-2').device, confirmationToken: 'cfm.another-token', idempotencyKey },
    });
    expect(payload(other).error).toMatchObject({ code: 'conflict', apiCode: 'idempotency_conflict' });
    expect(h.fake.state.executed).toEqual(['revoke.device']);
  });

  it('removes a team seat only after its confirmed second call', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:teams:manage'));
    const args = { teamId: U1.team, memberId: U1.member };
    const preview = payload(await client.callTool({ name: 'account_remove_team_member', arguments: args }));
    expect(preview.confirm.arguments).toMatchObject(args);
    const removed = payload(
      await client.callTool({ name: 'account_remove_team_member', arguments: preview.confirm.arguments }),
    );
    expect(removed).toMatchObject({ status: 'removed', memberId: U1.member });
    expect(h.fake.state.executed).toEqual(['teams.remove']);
  });

  it('changes and reads nothing while the owner stopped every agent', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const h = await createAccountHarness({ db });
    const client = await h.mcp(await h.token('account:teams:manage'));
    const create = async () =>
      payload(await client.callTool({ name: 'account_create_team', arguments: { name: 'Docs' } }));
    await db.prepare("INSERT INTO owner_stops (owner, stopped_at) VALUES ('user-1', 1)").run();
    expect((await create()).error.code).toBe('stopped_by_owner');
    expect(h.fake.state.executed).toEqual([]);
    expect(h.audits.at(-1)?.event).toMatchObject({ outcome: 'denied', target: 'account_create_team' });
    await db.prepare('DELETE FROM owner_stops').run();
    await create();
    expect(h.fake.state.executed).toEqual(['teams.create']);
  });

  it('generates an idempotency key per change, returns it, and replays a retry with the same key', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:teams:manage'));
    const first = payload(await client.callTool({ name: 'account_create_team', arguments: { name: 'Docs' } }));
    expect(first.team.name).toBe('Docs');
    expect(first.idempotency).toEqual({ key: expect.stringMatching(/^[A-Za-z0-9._:-]{8,128}$/), replayed: false });
    expect(h.fake.state.apiRequests.at(-1)?.idempotencyKey).toBe(first.idempotency.key);
    const second = payload(await client.callTool({ name: 'account_create_team', arguments: { name: 'Docs' } }));
    expect(second.idempotency.key).not.toBe(first.idempotency.key);
    const retry = payload(
      await client.callTool({
        name: 'account_create_team',
        arguments: { name: 'Docs', idempotencyKey: first.idempotency.key },
      }),
    );
    expect(retry.idempotency).toEqual({ key: first.idempotency.key, replayed: true });
    expect(h.fake.state.executed).toEqual(['teams.create', 'teams.create']);
    const conflict = await client.callTool({
      name: 'account_create_team',
      arguments: { name: 'Other', idempotencyKey: first.idempotency.key },
    });
    expect(payload(conflict).error).toMatchObject({ code: 'conflict', apiCode: 'idempotency_conflict' });
    expect(payload(conflict).error.remediation).toContain('new key');
    // The refused key is not handed back: retrying with it can only conflict again.
    expect(payload(conflict).error.idempotency).toBeUndefined();
  });

  it('passes a caller-supplied idempotency key through unchanged and refuses a malformed one', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:teams:manage'));
    await client.callTool({
      name: 'account_rename_team',
      arguments: { teamId: U1.team, name: 'Renamed', idempotencyKey: 'rename:team-0001' },
    });
    expect(h.fake.state.apiRequests.at(-1)).toMatchObject({
      method: 'PATCH',
      idempotencyKey: 'rename:team-0001',
      body: { name: 'Renamed' },
    });
    const bad = await client.callTool({
      name: 'account_create_team',
      arguments: { name: 'X', idempotencyKey: 'short' },
    });
    expect(bad.isError).toBe(true);
    expect(h.fake.state.apiRequests).toHaveLength(1);
  });

  it('makes upgrade quotes idempotent on requestId and returns the website checkout link', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:upgrades:write account:financial:read'));
    const quote = payload(
      await client.callTool({ name: 'account_create_upgrade_quote', arguments: { sourceOrderId: U1.order } }),
    );
    expect(quote.replayed).toBe(false);
    expect(quote.upgrade.website).toMatchObject({ kind: 'website', requiresHumanApproval: true });
    expect(h.fake.state.apiRequests.at(-1)?.body).toEqual({ sourceOrderId: U1.order, requestId: quote.requestId });
    const again = payload(
      await client.callTool({
        name: 'account_create_upgrade_quote',
        arguments: { sourceOrderId: U1.order, requestId: quote.requestId },
      }),
    );
    expect(again.replayed).toBe(true);
    expect(h.fake.state.executed).toEqual(['upgrades.quote']);
    expect(h.fake.state.exchanges[0]?.form.scope).toBe('account:financial:read account:upgrades:write');
  });

  it('invites a member, refusing one without product access before any request as the API does', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:teams:manage'));
    for (const access of [{}, { hasEngineerAccess: false, hasMarketingAccess: false }]) {
      const refused = await client.callTool({
        name: 'account_invite_team_member',
        arguments: { teamId: U1.team, email: 'new@example.test', ...access },
      });
      expect(payload(refused).error).toMatchObject({
        code: 'invalid_arguments',
        details: { issues: [{ path: 'hasEngineerAccess', message: 'At least one product access is required' }] },
      });
    }
    expect(h.fake.state.counts.token + h.fake.state.counts.api).toBe(0);
    const invited = payload(
      await client.callTool({
        name: 'account_invite_team_member',
        arguments: { teamId: U1.team, email: '  new@example.test ', hasMarketingAccess: true },
      }),
    );
    expect(invited.delivery).toBe('sent');
    expect(h.fake.state.apiRequests.at(-1)?.body).toEqual({ email: 'new@example.test', hasMarketingAccess: true });
    // An API validation refusal still passes through with its issues.
    h.fake.state.nextApiResponse = () =>
      Response.json(
        { code: 'invalid_request', error: 'Invalid email', issues: [{ path: 'email', message: 'Invalid' }] },
        { status: 400 },
      );
    const apiRefusal = await client.callTool({
      name: 'account_invite_team_member',
      arguments: { teamId: U1.team, email: 'x@example.test', hasEngineerAccess: true },
    });
    expect(payload(apiRefusal).error).toMatchObject({
      code: 'invalid_arguments',
      status: 400,
      details: { issues: [{ path: 'email', message: 'Invalid' }] },
    });
  });

  it('proposes a mission, submits and withdraws a publication through the contributor API', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('contributor:read contributor:write'));
    const mission = payload(
      await client.callTool({
        name: 'contributor_propose_mission',
        arguments: {
          title: 'Write tests',
          description: 'Cover the parser',
          expectedResult: 'A merged PR',
          evidenceType: 'pull request',
          estimatedMinutes: 90,
          eventType: 'tests',
        },
      }),
    );
    expect(mission.mission.status).toBe('proposed');
    const submitted = payload(
      await client.callTool({
        name: 'contributor_submit_publication',
        arguments: { title: 'My guide', channel: 'guide', bodyMarkdown: '# Guide' },
      }),
    );
    expect(submitted.publication.status).toBe('submitted');
    const preview = payload(
      await client.callTool({ name: 'contributor_withdraw_publication', arguments: { publicationId: U1.publication } }),
    );
    const withdrawn = payload(
      await client.callTool({ name: 'contributor_withdraw_publication', arguments: preview.confirm.arguments }),
    );
    expect(withdrawn.publication.status).toBe('withdrawn');
    expect(h.fake.state.executed).toEqual(['missions.propose', 'publications.submit', 'publications.withdraw']);
    expect(h.fake.state.apiRequests.every((r) => r.api === 'contributor')).toBe(true);
  });
});

describe('account and contributor modules: unclear failures after a change', () => {
  const KEY = /^[A-Za-z0-9._:-]{8,128}$/;
  /** A short API budget for the hanging answer; the test budget leaves room for a loaded machine. */
  const TIMEOUT_MS = 1_000;
  const TEST_BUDGET_MS = 20_000;
  const failures: [string, 'hang' | (() => Response), string][] = [
    ['no answer in time', 'hang', 'timeout'],
    [
      'a transport error',
      () => {
        throw new TypeError('connection reset');
      },
      'transport_error',
    ],
    ['a 5xx', () => Response.json({ code: 'internal_error', error: 'boom' }, { status: 503 }), 'upstream_unavailable'],
    ['a malformed answer', () => new Response('<html>', { status: 201 }), 'protocol_error'],
    ['an oversize answer', () => Response.json({ blob: 'x'.repeat(1024 * 1024 + 10) }, { status: 201 }), 'too_large'],
  ];

  it.each(failures)(
    'returns the idempotency key after %s, and a retry with it replays the committed change',
    async (_, after, code) => {
      const h = await createAccountHarness({ timeoutMs: TIMEOUT_MS });
      const client = await h.mcp(await h.token('account:teams:manage'));
      h.fake.state.afterCommit = after;
      const failed = await client.callTool({ name: 'account_create_team', arguments: { name: 'Docs' } });
      expect(failed.isError).toBe(true);
      const error = payload(failed).error;
      expect(error.code).toBe(code);
      expect(error.idempotency).toEqual({ key: expect.stringMatching(KEY) });
      expect(error.idempotency.key).toBe(h.fake.state.apiRequests.at(-1)?.idempotencyKey);
      expect(error.remediation).toContain('idempotency.key');
      // The change committed even though the caller never saw the answer.
      expect(h.fake.state.executed).toEqual(['teams.create']);
      const retry = payload(
        await client.callTool({
          name: 'account_create_team',
          arguments: { name: 'Docs', idempotencyKey: error.idempotency.key },
        }),
      );
      expect(retry.idempotency).toEqual({ key: error.idempotency.key, replayed: true });
      expect(retry.team.name).toBe('Docs');
      expect(h.fake.state.executed).toEqual(['teams.create']);
    },
    TEST_BUDGET_MS,
  );

  it(
    'returns the key of a confirmed change that timed out after committing, and its retry replays',
    async () => {
      const h = await createAccountHarness({ timeoutMs: TIMEOUT_MS });
      const client = await h.mcp(await h.token('account:security:manage'));
      const preview = payload(
        await client.callTool({ name: 'account_revoke_device', arguments: { deviceId: U1.device } }),
      );
      h.fake.state.afterCommit = 'hang';
      const failed = payload(
        await client.callTool({ name: 'account_revoke_device', arguments: preview.confirm.arguments }),
      ).error;
      expect(failed).toMatchObject({ code: 'timeout', idempotency: { key: preview.confirm.arguments.idempotencyKey } });
      const retry = payload(
        await client.callTool({ name: 'account_revoke_device', arguments: preview.confirm.arguments }),
      );
      expect(retry).toMatchObject({ status: 'revoked', idempotency: { replayed: true } });
      expect(h.fake.state.executed).toEqual(['revoke.device']);
    },
    TEST_BUDGET_MS,
  );

  it('returns the quote requestId after a 5xx, and a retry with it returns the same quote', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:upgrades:write account:financial:read'));
    h.fake.state.afterCommit = () => Response.json({ code: 'internal_error', error: 'boom' }, { status: 504 });
    const failed = payload(
      await client.callTool({ name: 'account_create_upgrade_quote', arguments: { sourceOrderId: U1.order } }),
    ).error;
    expect(failed.code).toBe('upstream_unavailable');
    expect(failed.requestId).toBe(
      (h.fake.state.apiRequests.at(-1)?.body as { requestId?: string } | undefined)?.requestId,
    );
    expect(failed.remediation).toContain('requestId');
    const retry = payload(
      await client.callTool({
        name: 'account_create_upgrade_quote',
        arguments: { sourceOrderId: U1.order, requestId: failed.requestId },
      }),
    );
    expect(retry).toMatchObject({ replayed: true, requestId: failed.requestId });
    expect(h.fake.state.executed).toEqual(['upgrades.quote']);
  });
});

describe('account and contributor modules: two connected apps of one user', () => {
  it('binds a confirmation token to the grant that previewed it', async () => {
    const h = await createAccountHarness();
    const appA = await h.mcp(await h.token('account:security:manage', 'user-1', 'grant-a'));
    const appB = await h.mcp(await h.token('account:security:manage', 'user-1', 'grant-b'));
    const preview = payload(await appA.callTool({ name: 'account_revoke_device', arguments: { deviceId: U1.device } }));
    const fromB = await appB.callTool({ name: 'account_revoke_device', arguments: preview.confirm.arguments });
    expect(payload(fromB).error.code).toBe('confirmation_stale');
    expect(h.fake.state.executed).toEqual([]);
    const fromA = payload(await appA.callTool({ name: 'account_revoke_device', arguments: preview.confirm.arguments }));
    expect(fromA.status).toBe('revoked');
    expect(h.fake.state.executed).toEqual(['revoke.device']);
  });

  it('keys idempotency by grant and operation: one key in two grants or two operations runs each', async () => {
    const h = await createAccountHarness();
    const appA = await h.mcp(await h.token('account:teams:manage', 'user-1', 'grant-a'));
    const appB = await h.mcp(await h.token('account:teams:manage', 'user-1', 'grant-b'));
    const idempotencyKey = 'shared-key-0001';
    const a = payload(await appA.callTool({ name: 'account_create_team', arguments: { name: 'T', idempotencyKey } }));
    const b = payload(await appB.callTool({ name: 'account_create_team', arguments: { name: 'T', idempotencyKey } }));
    expect([a.idempotency.replayed, b.idempotency.replayed]).toEqual([false, false]);
    const renamed = payload(
      await appA.callTool({ name: 'account_rename_team', arguments: { teamId: U1.team, name: 'R', idempotencyKey } }),
    );
    expect(renamed.idempotency.replayed).toBe(false);
    expect(h.fake.state.executed).toEqual(['teams.create', 'teams.create', 'teams.rename']);
    const replay = payload(
      await appB.callTool({ name: 'account_create_team', arguments: { name: 'T', idempotencyKey } }),
    );
    expect(replay.idempotency.replayed).toBe(true);
    expect(new Set(h.fake.state.apiRequests.map((r) => r.authorization)).size).toBe(2);
  });
});

describe('account and contributor modules: input checks match the API', () => {
  it('trims strings as the API does and refuses blank ones before any request', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:teams:manage contributor:write'));
    await client.callTool({ name: 'account_create_team', arguments: { name: '  Docs  ' } });
    expect(h.fake.state.apiRequests.at(-1)?.body).toEqual({ name: 'Docs' });
    const blank = await client.callTool({ name: 'account_create_team', arguments: { name: '   ' } });
    expect(blank.isError).toBe(true);
    const shortTitle = await client.callTool({
      name: 'contributor_submit_publication',
      arguments: { title: '  ab  ', channel: 'guide', bodyMarkdown: '# Guide' },
    });
    expect(shortTitle.isError).toBe(true);
    expect(h.fake.state.apiRequests).toHaveLength(1);
  });

  it('accepts only an http(s) contentUrl, as the API does', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('contributor:write'));
    for (const contentUrl of ['ftp://example.test/post', 'javascript:alert(1)', 'mailto:a@example.test']) {
      const refused = await client.callTool({
        name: 'contributor_submit_publication',
        arguments: { title: 'My post', channel: 'x_en', contentUrl },
      });
      expect(refused.isError).toBe(true);
    }
    expect(h.fake.state.apiRequests).toHaveLength(0);
    await client.callTool({
      name: 'contributor_submit_publication',
      arguments: { title: 'My post', channel: 'x_en', contentUrl: ' https://example.test/post ' },
    });
    expect(h.fake.state.apiRequests.at(-1)?.body).toMatchObject({ contentUrl: 'https://example.test/post' });
  });

  it.each([
    [{ channel: 'x_en' }, 'contentUrl'],
    [{ channel: 'blog' }, 'bodyMarkdown'],
    [{ channel: 'both', contentUrl: 'https://example.test/p', excerpt: 'Short' }, 'bodyMarkdown'],
  ])('applies the API publication channel rule to %o before any request', async (fields, path) => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('contributor:write'));
    const refused = await client.callTool({
      name: 'contributor_submit_publication',
      arguments: { title: 'My post', ...fields },
    });
    expect(payload(refused).error).toMatchObject({ code: 'invalid_arguments', details: { issues: [{ path }] } });
    expect(h.fake.state.counts.token + h.fake.state.counts.api).toBe(0);
  });
});

describe('account and contributor modules: handoffs and secrecy', () => {
  it('returns website handoff links for website-only actions instead of performing them', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(
      await h.token('account:licenses:read account:financial:read account:security:read contributor:read'),
    );
    const licenses = payload(await client.callTool({ name: 'account_list_licenses', arguments: {} }));
    expect(licenses.manage).toMatchObject({ kind: 'website', requiresHumanApproval: true, action: 'manage_license' });
    expect(licenses.items[0].keyPreview).toBe('AKAPP-****-7Q2X');
    const payouts = payload(await client.callTool({ name: 'account_get_payouts', arguments: {} }));
    expect(payouts.eligibility.request).toMatchObject({ kind: 'website', action: 'request_payout' });
    const keys = payload(await client.callTool({ name: 'account_list_api_keys', arguments: {} }));
    expect(keys.manage.action).toBe('manage_api_keys');
    const application = payload(await client.callTool({ name: 'contributor_get_application', arguments: {} }));
    expect(application.apply.action).toBe('apply');
    expect(h.fake.state.apiRequests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('never logs or audits a token, an idempotency key or a confirmation token, and never returns an access token', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = await createAccountHarness();
    const subject = await h.token(ALL);
    const client = await h.mcp(subject);
    h.fake.state.nextApiResponse = () =>
      Response.json({ code: 'invalid_request', error: `bad ${subject} here`, echo: subject }, { status: 400 });
    const failed = JSON.stringify(await client.callTool({ name: 'account_get_overview', arguments: {} }));
    expect(failed).not.toContain(subject);
    const created = payload(await client.callTool({ name: 'account_create_team', arguments: { name: 'T' } }));
    const preview = payload(
      await client.callTool({ name: 'account_revoke_cli_session', arguments: { sessionId: U1.session } }),
    );
    await client.callTool({ name: 'account_revoke_cli_session', arguments: preview.confirm.arguments });
    const delegated = [...h.fake.grants.keys()];
    expect(delegated.length).toBeGreaterThan(0);
    const audits = JSON.stringify(h.audits.map((a) => a.event));
    for (const secret of [subject, ...delegated, created.idempotency.key, preview.confirmationToken]) {
      expect(audits).not.toContain(secret);
    }
    const results = JSON.stringify([created, preview]);
    for (const secret of [subject, ...delegated]) expect(results).not.toContain(secret);
    const logs = JSON.stringify(logged.mock.calls);
    logged.mockRestore();
    for (const secret of [subject, ...delegated, created.idempotency.key, preview.confirmationToken]) {
      expect(logs).not.toContain(secret);
    }
    expect(h.audits.map((a) => a.event.action)).toEqual(expect.arrayContaining(['account.tool.call']));
    expect(h.audits.find((a) => a.event.outcome === 'error')?.event.detail).toMatchObject({
      code: 'invalid_arguments',
      status: 400,
      apiCode: 'invalid_request',
    });
  });

  it('records that nobody knows whether a change went through after a server error, never for a read', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token(ALL));
    const broken = () => Response.json({ code: 'internal' }, { status: 503 });
    h.fake.state.nextApiResponse = broken;
    await client.callTool({ name: 'account_create_team', arguments: { name: 'T' } });
    h.fake.state.nextApiResponse = broken;
    await client.callTool({ name: 'account_get_overview', arguments: {} });
    const failures = h.audits.flatMap(({ event }) => (event.outcome === 'error' ? [event.detail] : []));
    expect(failures.map((detail) => [detail?.effect, detail?.outcomeUnknown])).toEqual([
      ['write', true],
      ['read', undefined],
    ]);
  });

  it('fits the per-invocation budget: 3 external requests cold, 1 cached, one audit event per call', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:read account:security:manage'));
    await client.callTool({ name: 'account_get_overview', arguments: {} });
    expect(h.fake.state.counts).toEqual({ metadata: 1, token: 1, api: 1 });
    await client.callTool({ name: 'account_get_entitlements', arguments: {} });
    expect(h.fake.state.counts).toEqual({ metadata: 1, token: 1, api: 2 });
    await client.callTool({ name: 'account_revoke_device', arguments: { deviceId: U1.device } });
    expect(h.fake.state.counts).toEqual({ metadata: 1, token: 2, api: 3 });
    expect(h.audits).toHaveLength(3);
  });

  it('reuses the delegated token within its lifetime and exchanges again after it expires', async () => {
    const h = await createAccountHarness();
    const client = await h.mcp(await h.token('account:read'));
    await client.callTool({ name: 'account_get_overview', arguments: {} });
    await client.callTool({ name: 'account_get_entitlements', arguments: {} });
    expect(h.fake.state.counts.token).toBe(1);
    h.clock.now += 61_000;
    await client.callTool({ name: 'account_get_overview', arguments: {} });
    expect(h.fake.state.counts.token).toBe(2);
  });
});
