import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import {
  createBuildWithAkModule,
  duplicateBuildWithAkWarning,
  isLegacyBuildWithAkUrl,
} from '../../src/modules/build-with-ak/index.js';
import { ISSUER, RESOURCE } from '../helpers.js';
import { API_KEY, API_KEY_HEADER, UPSTREAM_URL } from '../upstream/fake-upstream.js';
import { createGatewayHarness } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const LEGACY_URL = 'https://bwak.agentkit.best/mcp';
const SERVING = {
  MODULES: 'gateway,build_with_ak',
  AGENTKIT_MCP_GATEWAY_CLIENT_ID: 'agentkit-mcp-gateway',
  AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: 'test-gateway-secret-0123456789abcdef',
  BUILD_WITH_AK_AUDIENCE: `${ISSUER}/api/build-with-ak`,
};

const config = (env: Record<string, string>) =>
  parseConfig(
    { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, AUTH_MODE: 'required', DEPLOY_ENV: 'test', ...env },
    { version: '0.0.0-test' },
  );

const harness = (env: Record<string, string> = SERVING) =>
  createGatewayHarness(
    env,
    {},
    env.MODULES?.includes('build_with_ak') ? { extraModules: [createBuildWithAkModule()] } : {},
  );

describe('legacy Build with AK endpoint detection', () => {
  it('recognizes the standalone host and paths below the configured API base only', () => {
    const c = config(SERVING);
    expect(isLegacyBuildWithAkUrl(c, LEGACY_URL)).toBe(true);
    expect(isLegacyBuildWithAkUrl(c, 'https://BWAK.agentkit.best/')).toBe(true);
    expect(isLegacyBuildWithAkUrl(c, `${ISSUER}/api/build-with-ak/mcp`)).toBe(true);
    expect(isLegacyBuildWithAkUrl(c, `${ISSUER}/api/build-with-ak-other/mcp`)).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, `${ISSUER}/mcp`)).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, 'https://mcp.agentkit.best/mcp')).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, 'not a url')).toBe(false);
  });

  it('matches the standalone host case-insensitively and with a trailing dot', () => {
    const c = config(SERVING);
    expect(isLegacyBuildWithAkUrl(c, 'https://bwak.agentkit.best./mcp')).toBe(true);
    expect(isLegacyBuildWithAkUrl(c, 'https://BWAK.Agentkit.Best./mcp')).toBe(true);
    expect(isLegacyBuildWithAkUrl(c, 'https://bwak.agentkit.best../mcp')).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, 'https://xbwak.agentkit.best/mcp')).toBe(false);
  });

  it('matches the API path only on the API origin', () => {
    const c = config(SERVING);
    expect(isLegacyBuildWithAkUrl(c, 'https://other.example/api/build-with-ak/mcp')).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, 'https://other.example/api/build-with-ak')).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, `${ISSUER}:8443/api/build-with-ak/mcp`)).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, `${ISSUER.replace('https:', 'http:')}/api/build-with-ak/mcp`)).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, `${ISSUER}/api/build-with-ak`)).toBe(true);
  });

  it('matches no path on the API origin when the API base URL is a bare origin', () => {
    const c = config({ ...SERVING, BUILD_WITH_AK_API_URL: `${ISSUER}/` });
    expect(c.buildWithAkApiUrl).toBe(ISSUER);
    expect(isLegacyBuildWithAkUrl(c, `${ISSUER}/mcp`)).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, `${ISSUER}/api/build-with-ak/mcp`)).toBe(false);
    expect(isLegacyBuildWithAkUrl(c, ISSUER)).toBe(false);
    // The standalone host still matches.
    expect(isLegacyBuildWithAkUrl(c, LEGACY_URL)).toBe(true);
  });

  it('warns only while the module is enabled and configured', () => {
    expect(duplicateBuildWithAkWarning(config(SERVING), LEGACY_URL, 'c1')).toContain('DELETE /api/v1/connections/c1');
    expect(duplicateBuildWithAkWarning(config({ MODULES: 'gateway' }), LEGACY_URL)).toBeUndefined();
    expect(duplicateBuildWithAkWarning(config({ ...SERVING, BUILD_WITH_AK_AUDIENCE: '' }), LEGACY_URL)).toBeUndefined();
    expect(duplicateBuildWithAkWarning(config(SERVING), UPSTREAM_URL)).toBeUndefined();
  });
});

describe('connection routes: duplicate Build with AK warning', () => {
  it('creates the connection and warns, naming the duplication and both remedies', async () => {
    const h = await harness();
    const manager = await h.token(MANAGE);
    const created = await h.addConnection(manager, 'bwak', LEGACY_URL);
    expect(created.status).toBe(201);
    expect(created.json.catalog).toBeDefined();
    const id = created.json.connection.id;
    expect(created.json.warnings).toHaveLength(1);
    const [warning] = created.json.warnings;
    expect(warning).toContain('build_with_ak');
    expect(warning).toContain(`DELETE /api/v1/connections/${id}`);
    expect(warning).toContain('MODULES');
    // The connection exists and works: a warning, never a refusal.
    expect((await h.api('GET', `/connections/${id}`, manager)).status).toBe(200);
  });

  it('warns again on refresh and on a credential change that refreshes', async () => {
    const h = await harness();
    const manager = await h.token(MANAGE);
    const id = (await h.addConnection(manager, 'bwak', LEGACY_URL)).json.connection.id;
    const refreshed = await h.api('POST', `/connections/${id}/refresh`, manager);
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.warnings?.[0]).toContain('build_with_ak');
    const patched = await h.api('PATCH', `/connections/${id}`, manager, {
      credential: { type: 'api_key', headers: { [API_KEY_HEADER]: API_KEY } },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.warnings?.[0]).toContain('build_with_ak');
  });

  it('warns in the result of a catalog refresh job', async () => {
    const h = await harness();
    const manager = await h.token(MANAGE);
    const id = (await h.addConnection(manager, 'bwak', LEGACY_URL)).json.connection.id;
    const created = await h.api('POST', '/jobs', manager, { kind: 'catalog_refresh', connectionId: id });
    expect(created.status).toBe(202);
    let job: { status?: string; result?: { structuredContent?: { warnings?: string[] } } } = {};
    await vi.waitFor(
      async () => {
        job = (await h.api('GET', `/jobs/${created.json.job.id}`, manager)).json.job;
        expect(job.status).toBe('completed');
      },
      { timeout: 3000, interval: 20 },
    );
    expect(job.result?.structuredContent?.warnings?.[0]).toContain('build_with_ak');
  });

  it('adds no warnings field for another upstream', async () => {
    const h = await harness();
    const manager = await h.token(MANAGE);
    const created = await h.addConnection(manager);
    expect(created.status).toBe(201);
    expect(created.json).not.toHaveProperty('warnings');
    const refreshed = await h.api('POST', `/connections/${created.json.connection.id}/refresh`, manager);
    expect(refreshed.json).not.toHaveProperty('warnings');
  });

  it('does not warn when the module is off', async () => {
    const h = await harness({ MODULES: 'gateway' });
    const manager = await h.token(MANAGE);
    const created = await h.addConnection(manager, 'bwak', LEGACY_URL);
    expect(created.status).toBe(201);
    expect(created.json).not.toHaveProperty('warnings');
  });

  it('warns in an import plan', async () => {
    const h = await harness();
    const manager = await h.token(MANAGE);
    const preview = await h.api('POST', '/connections/import/preview', manager, {
      config: { mcpServers: { bwak: { url: LEGACY_URL }, other: { url: UPSTREAM_URL } } },
    });
    expect(preview.status).toBe(200);
    const bySource = Object.fromEntries(
      preview.json.items.map((item: { source: string; warnings: string[] }) => [item.source, item.warnings]),
    );
    expect(bySource.bwak).toHaveLength(1);
    expect(bySource.bwak[0]).toContain('build_with_ak');
    expect(bySource.other).toEqual([]);
  });
});
