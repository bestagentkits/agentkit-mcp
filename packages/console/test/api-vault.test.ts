import { describe, expect, it } from 'vitest';
import { createClient } from '../src/app/api.js';
import {
  credentialBody,
  credentialLabel,
  effectText,
  ownsCredential,
  readDryRun,
  readEnvironments,
  readHistory,
  readOperations,
  readVersionDiff,
  readVersions,
} from '../src/app/api-vault-views.js';
import { NAV, navLock, TITLES } from '../src/app/app.js';
import { parseRoute } from '../src/app/router.js';

describe('API Vault pages', () => {
  it('routes the collection list and one collection, and nothing below it', () => {
    expect(parseRoute('/console/api-vault')).toEqual({ page: 'api_vault' });
    expect(parseRoute('/console/api-vault/c%201')).toEqual({ page: 'api_collection', id: 'c 1' });
    expect(parseRoute('/console/api-vault/c1/versions')).toEqual({ page: 'not_found' });
    expect(TITLES.api_vault).toBe('API Vault');
    const entry = NAV.flatMap((section) => section.items).find((item) => item.path === '/api-vault');
    if (!entry) throw new Error('API Vault navigation entry missing');
    expect(navLock(entry, ['observability:read'], undefined)).toBe('needs mcp:manage');
    expect(navLock(entry, ['mcp:manage'], undefined)).toBeNull();
  });

  it('reads operations with the review state of their tools', () => {
    const view = readOperations(
      {
        items: [
          { name: 'get_user', method: 'GET', path: '/users/{id}', risk: 'read' },
          { name: 'create_item', method: 'POST', path: '/items', risk: 'write' },
          { name: 'gone', method: 'GET', path: '/gone' },
          { method: 'GET' },
        ],
        total: 4,
        nextOffset: null,
      },
      {
        items: [
          { name: 'get_user', state: 'active', fingerprint: 'f1', approvedFingerprint: 'f1' },
          { name: 'create_item', state: 'quarantined', fingerprint: 'f2', approvedFingerprint: null },
          { name: 'gone', state: 'stale', fingerprint: 'f3', approvedFingerprint: 'f0' },
        ],
      },
    );
    expect(view.items.map((row) => [row.name, row.state, row.fingerprint])).toEqual([
      ['get_user', 'active', null],
      ['create_item', 'quarantined', 'f2'],
      ['gone', 'stale', null],
    ]);
    expect(view.dropped).toBe(1);
    expect(view.total).toBe(4);
    // Without the tool list, the state is unknown and nothing is offered for approval.
    expect(readOperations({ items: [{ name: 'a', method: 'GET', path: '/a' }] }, null).items[0]).toMatchObject({
      state: 'unknown',
      fingerprint: null,
    });
  });

  it('reads environments without any credential, only whether one is set', () => {
    const view = readEnvironments({
      items: [
        {
          id: 'e1',
          name: 'prod',
          baseUrl: 'https://api.example.test',
          active: true,
          hasCredential: false,
          secretRef: 'connection:c1',
          invoke: 'inherit',
          token: 'never read',
        },
        {
          id: 'e2',
          name: 'dev',
          baseUrl: 'https://dev.example.test',
          hasCredential: true,
          secretRef: 'environment:e2',
          credentialQuery: 'apikey',
          variables: { region: 'never read' },
        },
        {
          id: 'e3',
          name: 'moved',
          baseUrl: 'https://new.example.test',
          secretRef: 'connection:c1',
          needsCredential: true,
        },
      ],
    });
    expect(view.items.map((row) => [row.name, row.active, ownsCredential(row), row.hasCredential])).toEqual([
      ['prod', true, false, false],
      ['dev', false, true, true],
      ['moved', false, false, false],
    ]);
    expect(view.items.map(credentialLabel)).toEqual(["the collection's", 'own, set', 'needed for this host']);
    expect(view.items[1]).toMatchObject({ credentialQuery: 'apikey', variableNames: ['region'] });
    expect(JSON.stringify(view)).not.toContain('never read');
  });

  it('reads versions, diffs, dry runs and history defensively', () => {
    expect(
      readVersions({ items: [{ version: 2, reason: 'r', operations: 3 }, { version: 0 }], total: 2 }),
    ).toMatchObject({
      items: [{ version: 2, reason: 'r', operations: 3, environments: null }],
      dropped: 1,
    });
    const diff = readVersionDiff({
      diff: {
        operations: { added: ['a'], removed: ['b'], changed: [{ name: 'c', fields: ['path'], breaking: [] }] },
        environments: { added: [], removed: [], changed: [{ name: 'prod', fields: ['baseUrl'] }] },
        breaking: [{ code: 'operation_removed', at: 'b', operation: 'b' }],
      },
    });
    expect(diff).toEqual({
      added: ['a'],
      removed: ['b'],
      changed: ['c'],
      environments: { added: [], removed: [], changed: ['prod'] },
      breaking: ['b: operation_removed (b)'],
    });
    expect(readVersionDiff('nope')).toBeNull();
    expect(readDryRun({ dryRun: true, action: 'x', effects: ['version_recorded', 7], diff: null })).toEqual({
      action: 'x',
      effects: ['version_recorded'],
      diff: null,
    });
    // A change answer is not a dry run: the page never mistakes one for the other.
    expect(readDryRun({ changed: true })).toBeNull();
    expect(
      readHistory({ items: [{ id: 'h1', operation: 'get_user', outcome: 'success', status: 200 }, {}] }),
    ).toMatchObject({
      items: [{ id: 'h1', operation: 'get_user', outcome: 'success', status: 200, environment: null }],
      dropped: 1,
    });
    expect(effectText('approvals_voided')).toMatch(/cancels approvals/);
    expect(effectText('something_new')).toBe('something_new');
  });

  it('builds a credential body from the form and refuses a malformed one', () => {
    const value = `v${Date.now()}`;
    expect(credentialBody('basic', ` ${value} `, undefined, 'admin')).toEqual({
      body: { credential: { type: 'basic', username: 'admin', password: ` ${value} ` } },
    });
    expect(credentialBody('basic', value, undefined, 'bad:name')).toEqual({ problem: expect.any(String) });
    expect(credentialBody('bearer', ` ${value} `)).toEqual({ body: { credential: { type: 'bearer', token: value } } });
    expect(credentialBody('api_key', value, 'X-Key')).toEqual({
      body: { credential: { type: 'api_key', headers: { 'X-Key': value } } },
    });
    expect(credentialBody('bearer', '  ')).toEqual({ problem: expect.any(String) });
    expect(credentialBody('bearer', 'a b')).toEqual({ problem: expect.any(String) });
    expect(credentialBody('api_key', value, 'bad header')).toEqual({ problem: expect.any(String) });
  });

  it('builds a protocol credential from its JSON document, never repeating the value in a problem', () => {
    const value = `v${Date.now()}`;
    const hmac = { type: 'hmac', secret: value, header: 'X-Signature', canonical: '{method} {path}' };
    expect(credentialBody('protocol', JSON.stringify(hmac, null, 2))).toEqual({ body: { credential: hmac } });
    for (const bad of [`{"type":"hmac","secret":"${value}"`, `["${value}"]`, `{"type":"bearer","token":"${value}"}`]) {
      const built = credentialBody('protocol', bad);
      expect(built).toEqual({ problem: expect.any(String) });
      expect(JSON.stringify(built)).not.toContain(value);
    }
  });

  it('sends a dry run as a query and a credential with PUT, through the console proxy', async () => {
    const sent: { url: string; method: string | undefined; body: unknown }[] = [];
    const client = createClient({
      fetch: async (url, init) => {
        sent.push({ url, method: init?.method, body: init?.body });
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
      csrf: () => 'csrf-1',
      locks: null,
    });
    await client.post(
      'POST /connections/{id}/versions/{version}/rollback',
      { id: 'c1', version: '2' },
      { expectedVersion: 3 },
      { dryRun: true },
    );
    await client.put(
      'PUT /connections/{id}/environments/{envId}/credential',
      { id: 'c1', envId: 'e1' },
      { credential: {} },
    );
    await client.del(
      'DELETE /connections/{id}/environments/{envId}/credential',
      { id: 'c1', envId: 'e1' },
      { dryRun: true },
    );
    expect(sent.map((entry) => [entry.method, entry.url])).toEqual([
      ['POST', '/console/api/v1/connections/c1/versions/2/rollback?dryRun=true'],
      ['PUT', '/console/api/v1/connections/c1/environments/e1/credential'],
      ['DELETE', '/console/api/v1/connections/c1/environments/e1/credential?dryRun=true'],
    ]);
  });
});
