import { afterEach, describe, expect, it, vi } from 'vitest';
import { CANARY, canaryForms, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';
import { countRows, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * Guards of agent authoring (ADR 0037) beyond the main suite: a draft test that lends a stored
 * credential obeys every Deny its collection would, the drafting client registers nothing by any
 * route while its draft lives, and the provenance URL keeps no secret.
 */

const MANAGE = 'mcp:manage';
const ON = { API_VAULT_ENABLED: 'true' };
const DOC = ['# API', '', '## DELETE /v1/items/{id} - Remove', '', '## GET /v1/users/{id} - Get a user'].join('\n');

async function setup() {
  const rest = createFakeRest();
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const h = await createGatewayHarness(ON, { resolver: async () => ['93.184.216.34'] }, { intercept: rest.handle });
  const authorToken = await h.token(MANAGE, 'user-1', 'agent-author');
  const consoleToken = await h.token(MANAGE, 'user-1', 'console');
  const author = await h.mcp(authorToken);
  const call = async (name: string, args: Record<string, unknown>) =>
    payload((await author.callTool({ name, arguments: args })) as never) as Payload;
  const billing = async () => {
    const created = await h.api('POST', '/connections', consoleToken, {
      kind: 'rest',
      name: 'billing',
      environment: { baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
    });
    expect(created.status).toBe(201);
    return created.json.connection.id as string;
  };
  const draftApprovals = () => countRows(h, "SELECT COUNT(*) AS n FROM approvals WHERE connection_id LIKE 'draft:%'");
  return { h, rest, logs, authorToken, consoleToken, call, billing, draftApprovals };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API authoring: a draft test obeys the lent collection policy', () => {
  const denials: [string, (id: string) => { path: string; method: 'PUT' | 'POST'; body: Payload }][] = [
    ['the collection', () => ({ method: 'PUT', path: 'policy', body: { mode: 'deny' } })],
    [
      'the owner',
      () => ({ method: 'POST', path: '', body: { level: 'user', target: '*', action: 'invoke', effect: 'deny' } }),
    ],
    [
      'the operation name',
      (id) => ({
        method: 'POST',
        path: '',
        body: { level: 'tool', target: `${id}/delete_items_id`, action: 'invoke', effect: 'deny' },
      }),
    ],
  ];

  for (const [level, rule] of denials) {
    it(`refuses before asking anyone when ${level} is set to Deny, and sends nothing`, async () => {
      const { h, rest, consoleToken, call, billing, draftApprovals } = await setup();
      const id = await billing();
      const { method, path, body } = rule(id);
      const set = await h.api(method, path === '' ? '/policies' : `/connections/${id}/${path}`, consoleToken, body);
      expect(set.status).toBeLessThan(300);
      const draft = await call('api_draft_from_source', { source: DOC, baseUrl: REST_BASE_URL });
      const refused = await call('api_draft_test', {
        draftId: draft.draftId,
        operation: 'delete_items_id',
        arguments: { id: '1' },
        allowWrite: true,
        credentialFrom: { connection: 'billing' },
      });
      // The same code a call of the collection gets.
      expect(refused.error.code).toBe('policy_denied');
      expect(await draftApprovals()).toBe(0);
      expect(rest.count()).toBe(0);
    });
  }

  it('refuses an approved test once a Deny is set, without using the approval or sending the credential', async () => {
    const { h, rest, logs, consoleToken, call, billing, draftApprovals } = await setup();
    const id = await billing();
    const draft = await call('api_draft_from_source', { source: DOC, baseUrl: REST_BASE_URL });
    const args = {
      draftId: draft.draftId,
      operation: 'delete_items_id',
      arguments: { id: '1' },
      allowWrite: true,
      credentialFrom: { connection: 'billing' },
    };
    const first = await call('api_draft_test', args);
    expect(first.status).toBe('approval_required');
    const decided = await h.api('POST', `/approvals/${first.approvalId}/decision`, consoleToken, {
      decision: 'approved',
    });
    expect(decided.status).toBe(200);
    expect((await h.api('PUT', `/connections/${id}/policy`, consoleToken, { mode: 'deny' })).status).toBe(200);

    const refused = await call('api_draft_test', { ...args, approvalId: first.approvalId });
    expect(refused.error.code).toBe('policy_denied');
    expect(rest.count()).toBe(0);
    expect(await draftApprovals()).toBe(1);
    const approval = (await h.api('GET', `/approvals/${first.approvalId}`, consoleToken)).json.approval as Payload;
    expect(approval.status).toBe('approved');
    for (const text of [...h.bodies, ...logs]) {
      for (const form of canaryForms(CANARY)) expect(text).not.toContain(form);
    }
  });
});

describe('API authoring: the drafting client registers nothing while its draft lives', () => {
  it('refuses its import apply and operation writes with the save route code, and allows them from another client', async () => {
    const { h, rest, authorToken, consoleToken, call, billing } = await setup();
    const id = await billing();
    await call('api_draft_from_source', { source: '## GET /v1/users/{id}\n', baseUrl: REST_BASE_URL });
    const document = `curl ${REST_BASE_URL}/users/42`;
    const preview = await h.api('POST', '/connections/rest-import/preview', authorToken, { format: 'curl', document });
    expect(preview.status).toBe(200);
    const body = { format: 'curl', document, digest: preview.json.digest };

    const created = await h.api('POST', '/connections/rest-import/apply', authorToken, { ...body, name: 'users' });
    expect(created).toMatchObject({ status: 403, json: { error: 'separation_of_duties' } });
    const into = await h.api('POST', `/connections/${id}/import/preview`, authorToken, { format: 'curl', document });
    const merged = await h.api('POST', `/connections/${id}/import/apply`, authorToken, {
      format: 'curl',
      document,
      digest: into.json.digest,
    });
    expect(merged).toMatchObject({ status: 403, json: { error: 'separation_of_duties' } });
    const operation = { name: 'get_user', method: 'GET', path: '/users/{id}', risk: 'read' };
    const added = await h.api('POST', `/connections/${id}/operations`, authorToken, operation);
    expect(added).toMatchObject({ status: 403, json: { error: 'separation_of_duties' } });
    const direct = await h.api('POST', '/connections', authorToken, {
      kind: 'rest',
      name: 'direct',
      environment: { baseUrl: REST_BASE_URL },
      operations: [operation],
    });
    expect(direct).toMatchObject({ status: 403, json: { error: 'separation_of_duties' } });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM api_operations')).toBe(0);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM upstream_connections')).toBe(1);

    // A person's client imports the same document.
    const byPerson = await h.api('POST', '/connections/rest-import/apply', consoleToken, { ...body, name: 'users' });
    expect(byPerson.status).toBe(201);
    expect(rest.count()).toBe(0);
  });
});

describe('API authoring: provenance keeps no secret', () => {
  it('drops a path that holds a credential and reports the removal, keeping ordinary paths', async () => {
    const { h, call, consoleToken, logs } = await setup();
    // Synthetic values, built at runtime so no scanner reads them as committed secrets.
    const telegram = ['123456', `AA${'x'.repeat(33)}`].join(':');
    const slack = ['T01A2B3C4D', 'B01A2B3C4D', 'Q1w2E3r4'.repeat(3)];
    const tokenized = `raw-${'a1b2c3d4'.repeat(4)}`;
    const cases: [string, string, string[]][] = [
      [`https://api.telegram.org/bot${telegram}/getMe`, 'https://api.telegram.org', [telegram]],
      [`https://hooks.slack.com/services/${slack.join('/')}`, 'https://hooks.slack.com', [slack[2] as string]],
      [`https://docs.example/files/${tokenized}/openapi.yaml`, 'https://docs.example', [tokenized]],
      [
        `https://u:${'p4ss'.repeat(4)}@docs.example/x?api_key=${'k9'.repeat(8)}`,
        'https://docs.example/x',
        ['p4ss', 'k9k9'],
      ],
    ];
    for (const [sourceUrl, kept, secrets] of cases) {
      const draft = await call('api_draft_from_source', { source: '## GET /v1/x\n', sourceUrl });
      const stored = (await h.api('GET', `/api-drafts/${draft.draftId}`, consoleToken)).json as Payload;
      expect(stored.sourceUrl ?? stored.draft?.sourceUrl).toBe(kept);
      const listed = JSON.stringify((await h.api('GET', '/api-drafts', consoleToken)).json);
      const rows = JSON.stringify((await h.db.prepare('SELECT content FROM api_vault_drafts').all()).results);
      for (const secret of secrets) {
        for (const text of [JSON.stringify(draft), JSON.stringify(stored), listed, rows, ...logs]) {
          expect(text).not.toContain(secret);
        }
      }
      if (kept !== 'https://docs.example/x') {
        expect(JSON.stringify(stored)).toContain('"at":"sourceUrl"');
      }
    }
    const plain = await call('api_draft_from_source', {
      source: '## GET /v1/x\n',
      sourceUrl: 'https://docs.example/en-US/docs/getting-started-with-api-v2/2024-06-01',
    });
    expect(JSON.stringify(plain)).toContain('https://docs.example/en-US/docs/getting-started-with-api-v2/2024-06-01');
  });
});
