import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { sha256Hex, treeDigest } from '../../src/skillx/skill-tree.js';
import * as verify from '../../src/skillx/verify.js';
import { registerStoreSkillTools } from '../../src/swarm/store-skill-tools.js';
import { PACKAGE } from '../skills/library-registry.js';
import { createTestSigner, encoder, fixtureTrust, json, ORIGIN, stubFetch } from '../skillx/fixture-helpers.js';

afterEach(() => vi.restoreAllMocks());

const secret = `ghp_${'x'.repeat(30)}`;
const guide = 'references/guide.md';
const starter = '@bestagentkits/plan';

/** A signed, public release served over the same anonymous registry transport as a run. */
async function setup(identity = PACKAGE, trustSigner = true) {
  const signer = await createTestSigner();
  if (trustSigner)
    vi.spyOn(verify, 'defaultTrustSet').mockReturnValue(fixtureTrust([], { [signer.keyId]: signer.publicKey }));
  const name = identity === starter ? 'ak:plan' : 'notes';
  const version = identity === starter ? '0.1.0' : '1.2.0';
  const channel = identity === starter ? 'beta' : 'stable';
  const text = `---\nname: ${name}\ndescription: A verified description.\n---\n# Guidance\n`;
  const contents = new Map([
    ['SKILL.md', encoder.encode(text)],
    ['assets/binary', Uint8Array.of(0, 1, 2)],
    ['assets/invalid', Uint8Array.of(255, 255)],
    ['assets/large', new Uint8Array(32 * 1024 + 1).fill(65)],
    ['assets/secret', encoder.encode(secret)],
    [guide, encoder.encode('A public guide.')],
    ['scripts/declared', encoder.encode('declared script')],
    ['scripts/executable', encoder.encode('executable')],
  ]);
  const files = await Promise.all(
    [...contents].map(async ([path, bytes]) => ({
      path,
      mode: path.endsWith('executable') ? '100755' : '100644',
      sha256: await sha256Hex(bytes),
      size: bytes.length,
    })),
  );
  const digest = await treeDigest(files);
  const manifest = await signer.sign({
    schemaVersion: 'skillx.release/v1',
    identity,
    version,
    channel,
    kind: 'skill',
    releaseDigest: digest,
    artifactDigest: `sha256:${'c'.repeat(64)}`,
    artifactSize: 1024,
    files,
    fileCount: files.length,
    treeSize: files.reduce((sum, f) => sum + f.size, 0),
    publisher: { handle: identity.slice(1).split('/')[0] ?? '', verifiedBy: 'github' },
    sourceProvenance: null,
    declaredScripts: ['scripts/declared'],
    createdAt: '2026-11-01T00:00:00Z',
    signatureAlgorithm: 'ed25519',
  });
  const state = {
    visibility: 'public',
    paid: false,
    status: 'published',
    manifest,
    header: 'published',
    fileHeader: 'published',
    revoked: false,
    keysAvailable: true,
    releaseDigest: digest,
  };
  const prefix = `/api/v1/packages/${identity}/releases`;
  const filePrefix = `/api/v1/releases/${digest}/files/`;
  const registry = stubFetch((url) => {
    const path = url.pathname;
    if (path === '/api/search')
      return json({
        results: [
          { identity: '@acme/paid', isPaid: true },
          { identity, name: 'Unverified', description: secret },
        ],
        releasePackages:
          identity === starter ? [] : ['@agentkit/kit', '@acme/paid', '@acme/missing', identity, identity],
      });
    if (path === '/api/v1/keys')
      return state.keysAvailable ? json({ revoked: state.revoked ? [signer.keyId] : [] }) : json({}, 503);
    if (path === prefix)
      return json({
        identity,
        visibility: state.visibility,
        is_paid: state.paid,
        releases: [
          { version: '9.0.0', channel: 'stable', state: 'yanked' },
          { version, channel, state: state.status, releaseDigest: state.releaseDigest },
        ],
      });
    if (path === `${prefix}/${version}`)
      return new Response(state.manifest, { headers: { 'x-skillx-release-state': state.header } });
    if (path.startsWith(filePrefix) && url.searchParams.get('version') === version) {
      const bytes = contents.get(path.slice(filePrefix.length));
      if (bytes) return new Response(bytes.slice(), { headers: { 'x-skillx-release-state': state.fileHeader } });
    }
    return json({}, 404);
  });
  const server = new McpServer({ name: 'agentkit-mcp', version: '1' });
  registerStoreSkillTools(server, {
    config: parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gateway.example/mcp',
        OAUTH_ISSUER: 'https://issuer.example',
        MODULES: 'gateway',
        SKILL_LIBRARY_ENABLED: 'true',
        DATA_ENCRYPTION_KEYS: JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) }),
      },
      { version: '1' },
    ),
    db: undefined,
    audit: { record: async () => {} },
    authenticate: async () => new Response(null, { status: 401 }),
    skillxFetch: registry.fetch,
  });
  const client = new Client({ name: 'pi', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  onTestFinished(() => client.close());
  const pin = { identity, version, digest };
  return {
    client,
    text,
    pin,
    state,
    contents,
    calls: registry.calls,
    search: (query = 'Notes', limit = 3) =>
      client.callTool({ name: 'skills_store_search', arguments: { query, limit } }),
    read: (overrides: Record<string, string> = {}) =>
      client.callTool({ name: 'skills_store_read', arguments: { ...pin, ...overrides } }),
  };
}

it('discovers only signed public skills, reads the exact pinned files and never sends credentials', async () => {
  const h = await setup();
  const { tools } = await h.client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual(['skills_store_read', 'skills_store_search']);
  expect(tools.every((tool) => tool.annotations?.readOnlyHint && tool.annotations.openWorldHint)).toBe(true);
  const found = await h.search('Ghi chú', 1);
  expect(found.structuredContent).toEqual({
    results: [{ ...h.pin, name: 'notes', description: 'A verified description.' }],
  });
  expect(JSON.stringify(found)).not.toContain(secret);
  expect(h.calls[0]?.url).toContain('/api/search?q=ghi+chu&');
  expect((await h.read()).structuredContent).toEqual({ ...h.pin, path: 'SKILL.md', text: h.text });
  expect((await h.read({ path: guide })).structuredContent).toEqual({ ...h.pin, path: guide, text: 'A public guide.' });
  expect(h.calls.every((call) => call.authorization === null && call.url.startsWith(`${ORIGIN}/`))).toBe(true);
  expect(h.calls.some((call) => /\/(?:paid|kit)\/releases/.test(call.url))).toBe(false);
});

it('discovers the console’s explicitly versioned starter and verifies its raw file before projecting the name', async () => {
  const h = await setup(starter);
  expect((await h.search('planning')).structuredContent).toEqual({
    results: [{ ...h.pin, name: 'plan', description: 'A verified description.' }],
  });
  expect((await h.read()).structuredContent).toEqual({ ...h.pin, path: 'SKILL.md', text: h.text });
});

it('refuses private data in keywords, reserved kits and unsafe paths before any network access', async () => {
  const h = await setup();
  for (const q of [secret, 'Bearer abc123', 'email@example.org', 'https://example.org', 'a\nb', 'a'.repeat(36)]) {
    expect((await h.search(q)).isError).toBe(true);
  }
  for (const path of ['../file', 'dir\\file', 'dir/%2e%2e/file', '/file', '.env', 'dir/id_rsa', secret]) {
    expect((await h.read({ path })).isError).toBe(true);
  }
  for (const identity of ['@agentkit/cook', '@acme/ak-notes', '@acme/../another']) {
    expect((await h.read({ identity })).isError).toBe(true);
  }
  expect((await h.read({ version: '../stable' })).isError).toBe(true);
  expect(h.calls).toEqual([]);
});

it('rechecks current availability and revocations after a successful search', async () => {
  const h = await setup();
  expect((await h.search()).structuredContent).toMatchObject({ results: [h.pin] });
  for (const change of [
    { visibility: 'private' },
    { visibility: '' },
    { paid: true },
    { status: 'yanked' },
    { status: 'quarantined' },
    { header: 'yanked' },
    { fileHeader: 'quarantined' },
    { revoked: true },
    { releaseDigest: `sha256:${'1'.repeat(64)}` },
    { manifest: h.state.manifest.replace('github', 'admin') },
    { manifest: '{}' },
  ]) {
    const before = { ...h.state };
    Object.assign(h.state, change);
    expect((await h.read()).isError, JSON.stringify(Object.keys(change))).toBe(true);
    expect((await h.search()).structuredContent).toEqual({ results: [] });
    Object.assign(h.state, before);
  }
});

it('reports a revocation service outage instead of presenting an empty catalog or reusing old verification', async () => {
  const h = await setup();
  expect((await h.search()).structuredContent).toMatchObject({ results: [h.pin] });
  h.state.keysAvailable = false;
  expect((await h.read()).isError).toBe(true);
  const result = await h.search();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('store_unavailable');
});

it('rejects a signer outside official trust, a different pin and altered file bytes', async () => {
  const unknown = await setup(PACKAGE, false);
  expect((await unknown.read()).isError).toBe(true);
  expect((await unknown.search()).structuredContent).toEqual({ results: [] });
  const h = await setup();
  expect((await h.read({ digest: `sha256:${'0'.repeat(64)}` })).isError).toBe(true);
  expect((await h.read({ version: '9.0.0' })).isError).toBe(true);
  h.contents.set('SKILL.md', encoder.encode(h.text.replace('Guidance', 'Modified')));
  expect((await h.read()).isError).toBe(true);
  expect((await h.search()).structuredContent).toEqual({ results: [] });
});

it('withholds unsafe files, including signed binary and credential content, without requesting scripts or large files', async () => {
  const h = await setup();
  for (const path of [
    'assets/secret',
    'assets/binary',
    'assets/invalid',
    'assets/large',
    'scripts/declared',
    'scripts/executable',
    'missing',
  ]) {
    const result = await h.read({ path });
    expect(result.isError, path).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  expect(h.calls.some((call) => /\/(?:scripts\/|assets\/large|files\/missing)/.test(call.url))).toBe(false);
  expect(h.calls.some((call) => call.url.includes('/assets/binary'))).toBe(true);
});
