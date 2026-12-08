import { describe, expect, it } from 'vitest';
import { connectionNameFor, MAX_IMPORT_ENTRIES } from '../../src/modules/gateway/rest-import.js';
import { API_KEY, API_KEY_HEADER, UPSTREAM_URL } from '../upstream/fake-upstream.js';
import { auditRows, countRows, createGatewayHarness } from './gateway-harness.js';

const MANAGE = 'mcp:manage';

const config = () => ({
  mcpServers: {
    'GitHub Tools': { type: 'http', url: UPSTREAM_URL, headers: { [API_KEY_HEADER]: API_KEY } },
    open: { url: `${UPSTREAM_URL}?access_token=synthetic-query-secret-0003` },
    local: { command: 'npx', args: ['-y', 'some-server'], env: { TOKEN: ['synthetic', 'stdio', 'token'].join('-') } },
    legacy: { type: 'sse', url: 'https://legacy.test/sse' },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal client-config placeholder is the input under test.
    templated: { url: UPSTREAM_URL, headers: { Authorization: 'Bearer ${env:GITHUB_TOKEN}' } },
    internal: { url: 'https://rebind.test/mcp' },
    'github-tools': { url: UPSTREAM_URL },
  },
});

describe('MCP config import', () => {
  it('maps config keys to connection names', () => {
    expect(connectionNameFor('GitHub Tools')).toBe('github-tools');
    expect(connectionNameFor('1password')).toBe('mcp-1password');
    expect(connectionNameFor('***')).toBeNull();
    expect(connectionNameFor('a'.repeat(40))).toHaveLength(32);
  });

  it('previews without creating anything or echoing a secret', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const preview = await h.api('POST', '/connections/import/preview', manager, { config: config() });
    expect(preview.status).toBe(200);
    const byName = Object.fromEntries(preview.json.items.map((item: { source: string }) => [item.source, item]));
    expect(byName['GitHub Tools']).toMatchObject({
      name: 'github-tools',
      action: 'create',
      url: UPSTREAM_URL,
      credential: { type: 'headers', headerNames: [API_KEY_HEADER] },
    });
    expect(byName.open).toMatchObject({ action: 'create', url: `${UPSTREAM_URL}?access_token=REDACTED` });
    expect(byName.open.warnings[0]).toContain('access_token');
    expect(byName.local).toMatchObject({ action: 'refuse', reason: 'stdio_unsupported' });
    expect(byName.local.message).toContain('never runs commands');
    expect(byName.legacy).toMatchObject({ action: 'refuse', reason: 'sse_unsupported' });
    expect(byName.templated).toMatchObject({ action: 'refuse', reason: 'unresolved_variable' });
    expect(byName.internal).toMatchObject({ action: 'refuse', reason: 'blocked_destination' });
    expect(byName['github-tools']).toMatchObject({ action: 'refuse', reason: 'duplicate_name' });
    expect(preview.json.summary).toEqual({ create: 2, skip: 0, refuse: 5 });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM upstream_connections')).toBe(0);
    for (const secret of [API_KEY, 'synthetic-query-secret-0003', 'synthetic-env-secret-0004']) {
      expect(h.bodies.join('\n')).not.toContain(secret);
    }
  });

  it('applies the plan, sealing header values, and skips existing names on a second run', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const applied = await h.api('POST', '/connections/import/apply', manager, { config: JSON.stringify(config()) });
    expect(applied.status).toBe(200);
    expect(applied.json.summary).toEqual({ create: 2, skip: 0, refuse: 5 });
    const created = applied.json.items.filter((item: { id?: string }) => item.id);
    expect(created.map((item: { name: string }) => item.name).sort()).toEqual(['github-tools', 'open']);

    const { results } = await h.db.prepare('SELECT * FROM upstream_credentials').all();
    expect(results).toHaveLength(2);
    expect(JSON.stringify(results)).not.toContain(API_KEY);
    const stored = await h.db.prepare("SELECT url FROM upstream_connections WHERE name = 'open'").first();
    expect(JSON.stringify(stored)).not.toContain('synthetic-query-secret-0003');

    const github = created.find((item: { name: string }) => item.name === 'github-tools');
    const tested = await h.api('POST', `/connections/${github.id}/test`, manager);
    expect(tested.json).toMatchObject({ ok: true, connection: { status: 'connected', authType: 'headers' } });
    expect((await auditRows(h, 'gateway.connection.import'))[0]).toMatchObject({
      outcome: 'success',
      detail: { create: 2, skip: 0, refuse: 5 },
    });

    const again = await h.api('POST', '/connections/import/apply', manager, {
      config: config(),
      only: ['GitHub Tools'],
    });
    expect(again.json.items).toEqual([
      expect.objectContaining({ source: 'GitHub Tools', action: 'skip', reason: 'name_taken' }),
    ]);
    expect(h.bodies.join('\n')).not.toContain(API_KEY);
  });

  it('refuses a malformed config, an oversized one and an invoker token', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const bad = await h.api('POST', '/connections/import/preview', manager, { config: { servers: [] } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe('invalid_config');
    expect((await h.api('POST', '/connections/import/preview', manager, { config: '{' })).json.error).toBe(
      'invalid_config',
    );
    const many = Object.fromEntries(
      Array.from({ length: MAX_IMPORT_ENTRIES + 1 }, (_, i) => [`s${i}`, { url: UPSTREAM_URL }]),
    );
    expect((await h.api('POST', '/connections/import/apply', manager, { config: { mcpServers: many } })).status).toBe(
      400,
    );
    const vscode = await h.api('POST', '/connections/import/preview', manager, {
      config: { servers: { remote: { type: 'http', url: UPSTREAM_URL } } },
    });
    expect(vscode.json.summary).toEqual({ create: 1, skip: 0, refuse: 0 });
    const invoker = await h.api('POST', '/connections/import/apply', await h.token(`${MANAGE} mcp:invoke`), {
      config: config(),
    });
    expect(invoker.status).toBe(403);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM upstream_connections')).toBe(0);
  });
});
