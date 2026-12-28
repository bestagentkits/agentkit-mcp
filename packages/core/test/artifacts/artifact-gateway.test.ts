import { afterEach, describe, expect, it } from 'vitest';
import {
  FINALIZE_WINDOW_MS,
  intentNonce,
  principalDigest,
  sealIntent,
  UPLOAD_INTENT_TTL_MS,
} from '../../src/artifacts/artifact-intents.js';
import { MAX_ARTIFACT_BYTES_PER_OWNER, sha256Hex } from '../../src/artifacts/artifact-service.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import {
  ARTIFACT_GC_COST,
  createGatewayModule,
  SCHEDULED_PURGE_AUDIT_ROUNDS,
  SCHEDULED_PURGE_COUNTER_ROUNDS,
  SCHEMA_CHECK_QUERIES,
  scheduledPurgeCost,
} from '../../src/modules/gateway/index.js';
import { type RunCost, UNBOUNDED_RUN_BUDGET, WORKERS_FREE_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { createDohResolver, type Resolver } from '../../src/net/dns.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { auditRows, createGatewayHarness, KEYRING, type Payload, stubResolver } from '../gateway/gateway-harness.js';
import { STORAGE_FIXTURES, type StorageFixture } from './artifact-fixtures.js';

const MANAGE = 'mcp:manage';
const TEXT = new TextEncoder().encode('hello artifact\n');
const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 8, 0]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const HTML = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');

/** Transfer hosts the pull tests reach; every other host is never contacted. */
function transferFetch(contacted: string[]) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    contacted.push(url.host);
    if (url.host !== 'files.example.com') return new Response('unexpected host', { status: 500 });
    switch (url.pathname) {
      case '/notes.txt':
        return new Response(TEXT, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      case '/page.html':
        return new Response(HTML, { headers: { 'content-type': 'text/html' } });
      case '/tool.bin':
        return new Response(ELF, { headers: { 'content-type': 'application/octet-stream' } });
      case '/large.bin':
        return new Response(new Uint8Array(4096).fill(65), { headers: { 'content-type': 'text/plain' } });
      case '/moved':
        return new Response(null, { status: 302, headers: { location: 'https://evil.example.org/x' } });
      default:
        return new Response('missing', { status: 404 });
    }
  };
}

async function gzipOf(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(new Uint8Array(bytes)).body?.pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const fixtures: StorageFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

describe.each(STORAGE_FIXTURES)('artifact gateway on %s storage', (_name, makeFixture) => {
  async function setup(
    env: Record<string, string> = {},
    extra: {
      wrapDb?: (db: SqlDatabase) => SqlDatabase;
      transferLimit?: number;
      resolver?: Resolver;
      fetch?: typeof fetch;
    } = {},
  ) {
    const { wrapDb, transferLimit } = extra;
    const fixture = await makeFixture();
    fixtures.push(fixture);
    const clock = { now: Date.now() };
    const contacted: string[] = [];
    const h = await createGatewayHarness(
      { ARTIFACTS_ENABLED: 'true', ARTIFACTS_TRANSFER_HOSTS: 'files.example.com,rebind.test', ...env },
      {
        now: () => clock.now,
        fetch: extra.fetch ?? transferFetch(contacted),
        resolver: extra.resolver ?? stubResolver,
        rateLimits: {
          api_mutation: [],
          ...(transferLimit === undefined ? {} : { artifact_transfer: [{ windowMs: 60_000, limit: transferLimit }] }),
        },
      },
      { artifactStorage: fixture.storage, ...(wrapDb ? { wrapDb } : {}) },
    );
    const manage = await h.token(MANAGE);

    async function create(bearer: string, bytes: Uint8Array, overrides: Record<string, unknown> = {}) {
      return h.api('POST', '/artifacts', bearer, {
        filename: 'notes.txt',
        mimeType: 'text/plain',
        size: bytes.byteLength,
        sha256: await sha256Hex(bytes),
        ...overrides,
      });
    }

    async function put(upload: Payload, body: BodyInit, headers: Record<string, string> = upload.headers) {
      const res = await h.fetchApp(upload.url, {
        method: 'PUT',
        headers,
        body,
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      } as RequestInit);
      const text = await res.text();
      return { status: res.status, json: text ? (JSON.parse(text) as Payload) : null };
    }

    async function uploaded(bytes: Uint8Array, overrides: Record<string, unknown> = {}) {
      const created = await create(manage, bytes, overrides);
      expect(created.status).toBe(201);
      const sent = await put(created.json.upload, new Uint8Array(bytes));
      return { id: created.json.artifact.id as string, created, sent };
    }

    async function ready(bytes: Uint8Array, overrides: Record<string, unknown> = {}) {
      const { id, sent } = await uploaded(bytes, overrides);
      expect(sent.status).toBe(200);
      const finalized = await h.api('POST', `/artifacts/${id}/finalize`, manage);
      expect(finalized.status).toBe(200);
      return { id, artifact: finalized.json.artifact as Payload };
    }

    async function download(target: Payload, headers: Record<string, string> = target.headers) {
      return h.fetchApp(target.url, { method: 'GET', headers });
    }

    return { h, fixture, clock, contacted, manage, create, put, uploaded, ready, download };
  }

  it('stores, verifies, finalizes and serves an upload as an attachment', async () => {
    const t = await setup();
    const { id, artifact } = await t.ready(TEXT);
    expect(artifact).toMatchObject({ status: 'ready', filename: 'notes.txt', size: TEXT.byteLength, uploaded: true });
    expect(artifact.sha256).toBe(await sha256Hex(TEXT));

    const target = await t.h.api('POST', `/artifacts/${id}/download`, t.manage);
    expect(target.status).toBe(200);
    expect(target.json.download.url).toBe(`https://gw.test/api/v1/artifact-transfers/${id}`);
    // The intent travels in a header, never in the URL.
    expect(target.json.download.url).not.toContain('~');
    const res = await t.download(target.json.download);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(TEXT);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="notes.txt"/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(res.headers.get('cache-control')).toBe('private, no-store');

    const listed = await t.h.api('GET', '/artifacts', t.manage);
    expect(listed.json.items.map((item: Payload) => item.id)).toEqual([id]);
    expect(listed.json.usage).toMatchObject({ count: 1, bytes: TEXT.byteLength });
    expect(await t.fixture.count()).toBe(1);
  });

  it('never writes an intent, filename or storage key into the audit trail', async () => {
    const t = await setup();
    const { id } = await t.ready(TEXT, { filename: 'secret-plan.txt' });
    const target = await t.h.api('POST', `/artifacts/${id}/download`, t.manage);
    await t.download(target.json.download);
    const { results } = await t.h.db.prepare('SELECT target, detail FROM audit_events').all<Payload>();
    const dump = JSON.stringify(results);
    expect(dump).not.toContain('secret-plan');
    expect(dump).not.toContain(target.json.download.headers['Artifact-Intent']);
    const row = await t.h.db
      .prepare('SELECT storage_key, sealed_meta FROM artifacts WHERE id = ?')
      .bind(id)
      .first<Payload>();
    expect(dump).not.toContain(row?.storage_key);
    // The filename is sealed at rest.
    expect(row?.sealed_meta).not.toContain('secret-plan');
    expect((await auditRows(t.h, 'gateway.artifact.download')).map((r) => r.target)).toEqual([id]);
  });

  describe('authorization', () => {
    it('refuses callers without a manage token and hides other owners', async () => {
      const t = await setup();
      const { id } = await t.ready(TEXT);
      expect((await t.h.api('GET', '/artifacts')).status).toBe(401);
      expect((await t.h.api('GET', '/artifacts', await t.h.token('mcp:discover'))).status).toBe(403);
      const invoker = await t.h.token('mcp:manage mcp:invoke');
      expect((await t.create(invoker, TEXT)).json.error).toBe('separation_of_duties');

      const other = await t.h.token(MANAGE, 'user-2');
      expect((await t.h.api('GET', `/artifacts/${id}`, other)).status).toBe(404);
      expect((await t.h.api('POST', `/artifacts/${id}/finalize`, other)).status).toBe(404);
      expect((await t.h.api('POST', `/artifacts/${id}/download`, other)).status).toBe(404);
      expect((await t.h.api('DELETE', `/artifacts/${id}`, other)).status).toBe(404);
      expect((await t.h.api('GET', '/artifacts', other)).json.items).toEqual([]);
    });

    it('refuses a transfer without a valid intent for that artifact and action', async () => {
      const t = await setup();
      const first = await t.ready(TEXT);
      const second = await t.ready(TEXT);
      const target = (await t.h.api('POST', `/artifacts/${first.id}/download`, t.manage)).json.download;
      const intent = target.headers['Artifact-Intent'] as string;

      expect((await t.download(target, {})).status).toBe(401);
      expect((await t.download({ ...target, url: target.url.replace(first.id, second.id) })).status).toBe(401);
      const tampered = `${intent.slice(0, -2)}${intent.endsWith('AA') ? 'BB' : 'AA'}`;
      expect((await t.download(target, { 'Artifact-Intent': tampered })).status).toBe(401);
      // A download intent never authorizes an upload.
      const pending = await t.create(t.manage, TEXT);
      const crossAction = await t.put({ url: pending.json.upload.url }, TEXT, { 'Artifact-Intent': intent });
      expect(crossAction.status).toBe(401);
      expect(crossAction.json?.error).toBe('invalid_intent');
    });

    it('re-checks the artifact on every download: a deleted artifact stops serving at once', async () => {
      const t = await setup();
      const { id } = await t.ready(TEXT);
      const target = (await t.h.api('POST', `/artifacts/${id}/download`, t.manage)).json.download;
      expect((await t.download(target)).status).toBe(200);
      expect((await t.h.api('DELETE', `/artifacts/${id}`, t.manage)).status).toBe(204);
      expect((await t.download(target)).status).toBe(401);
      expect(await t.fixture.count()).toBe(0);
    });
  });

  it('rate limits the transfer routes per owner and audits each download intent once', async () => {
    const t = await setup({}, { transferLimit: 4 });
    // One PUT, two GETs under one intent and one under another reach the limit of 4.
    const { id } = await t.ready(TEXT);
    const first = (await t.h.api('POST', `/artifacts/${id}/download`, t.manage)).json.download;
    expect((await t.download(first)).status).toBe(200);
    expect((await t.download(first)).status).toBe(200);
    const second = (await t.h.api('POST', `/artifacts/${id}/download`, t.manage)).json.download;
    expect((await t.download(second)).status).toBe(200);
    const limited = await t.download(second);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(await limited.json()).toMatchObject({ error: 'rate_limited', retryAfter: expect.any(Number) });
    expect((await t.download(first)).status).toBe(429);
    // A bad intent is refused before it can spend the owner's limit or be counted.
    expect((await t.download(first, { 'Artifact-Intent': 'x' })).status).toBe(401);

    const downloads = await auditRows(t.h, 'gateway.artifact.download');
    expect(downloads.map((row) => row.target)).toEqual([id, id]);
    const refusals = await auditRows(t.h, 'gateway.artifact.transfer');
    expect(refusals).toEqual([
      expect.objectContaining({
        outcome: 'denied',
        target: id,
        detail: expect.objectContaining({ bucket: 'artifact_transfer' }),
      }),
    ]);
    // Another owner's transfers are counted apart.
    const other = await t.h.token(MANAGE, 'user-2');
    const created = await t.create(other, TEXT);
    expect((await t.put(created.json.upload, new Uint8Array(TEXT))).status).toBe(200);
  });

  it('refuses expired upload and download intents', async () => {
    const t = await setup();
    const created = await t.create(t.manage, TEXT);
    const pending = created.json.artifact.id as string;
    // The reservation outlives the intent here, so only the intent's own expiry can refuse the upload.
    await t.h.db
      .prepare('UPDATE artifacts SET expires_at = expires_at + ? WHERE id = ?')
      .bind(60 * 60 * 1000, pending)
      .run();
    t.clock.now += UPLOAD_INTENT_TTL_MS + 1;
    expect((await t.h.api('GET', `/artifacts/${pending}`, t.manage)).json.artifact.status).toBe('pending');
    const late = await t.put(created.json.upload, TEXT);
    expect(late.status).toBe(401);
    expect(late.json?.error).toBe('invalid_intent');
    expect(await t.fixture.count()).toBe(0);

    const { id } = await t.ready(TEXT);
    const target = (await t.h.api('POST', `/artifacts/${id}/download`, t.manage)).json.download;
    t.clock.now += 5 * 60 * 1000 + 1;
    expect((await t.download(target)).status).toBe(401);
  });

  it('keeps an upload that completes near the end of its intent open for finalize', async () => {
    const t = await setup();
    const created = await t.create(t.manage, TEXT);
    const id = created.json.artifact.id as string;
    t.clock.now += UPLOAD_INTENT_TTL_MS - 1000;
    expect((await t.put(created.json.upload, TEXT)).status).toBe(200);
    // Past the original reservation, inside the finalize window the upload opened.
    t.clock.now += 5 * 60 * 1000;
    const finalized = await t.h.api('POST', `/artifacts/${id}/finalize`, t.manage);
    expect(finalized.status).toBe(200);
    expect(finalized.json.artifact.status).toBe('ready');

    // An upload never finalized still expires once that window has passed.
    const abandoned = await t.uploaded(TEXT);
    expect(abandoned.sent.status).toBe(200);
    t.clock.now += FINALIZE_WINDOW_MS + 1;
    expect((await t.h.api('POST', `/artifacts/${abandoned.id}/finalize`, t.manage)).status).toBe(404);
  });

  describe('content inspection', () => {
    it('refuses executable content and keeps none of its bytes', async () => {
      const t = await setup();
      const { id, sent } = await t.uploaded(ELF, { filename: 'tool', mimeType: 'application/octet-stream' });
      expect(sent.status).toBe(422);
      expect(sent.json?.error).toBe('artifact_refused');
      expect(await t.fixture.count()).toBe(0);
      expect((await t.h.api('GET', `/artifacts/${id}`, t.manage)).status).toBe(404);
    });

    it('quarantines active markup declared as text and a mismatched image', async () => {
      const t = await setup();
      const html = await t.ready(HTML, { filename: 'notes.txt', mimeType: 'text/plain' });
      expect(html.artifact).toMatchObject({ status: 'quarantined', quarantineReason: 'active_content' });
      const fake = await t.ready(TEXT, { filename: 'photo.png', mimeType: 'image/png' });
      expect(fake.artifact).toMatchObject({ status: 'quarantined', quarantineReason: 'mime_mismatch' });
      const real = await t.ready(PNG, { filename: 'photo.png', mimeType: 'image/png' });
      expect(real.artifact.status).toBe('ready');
      // A quarantined artifact is kept for its owner but never served.
      const refused = await t.h.api('POST', `/artifacts/${html.id}/download`, t.manage);
      expect(refused.status).toBe(409);
      expect(refused.json.error).toBe('artifact_not_ready');
    });

    it('quarantines archives without opening them, a compression bomb included', async () => {
      const t = await setup();
      const zip = await t.ready(ZIP, { filename: 'bundle.zip', mimeType: 'application/zip' });
      expect(zip.artifact).toMatchObject({ status: 'quarantined', quarantineReason: 'archive' });
      // 16 MiB of zeros compress to a few KiB: stored as received, never expanded.
      const bomb = await gzipOf(new Uint8Array(16 * 1024 * 1024));
      expect(bomb.byteLength).toBeLessThan(64 * 1024);
      const gz = await t.ready(bomb, { filename: 'data.gz', mimeType: 'application/gzip' });
      expect(gz.artifact).toMatchObject({ status: 'quarantined', quarantineReason: 'archive', size: bomb.byteLength });
    });
  });

  describe('upstream pull', () => {
    it('contacts no host while the owner stopped every agent', async () => {
      const t = await setup();
      await ensureSchema(t.h.db);
      await t.h.db.prepare("INSERT INTO owner_stops (owner, stopped_at) VALUES ('user-1', 1)").run();
      const refused = await t.h.api('POST', '/artifacts/pull', t.manage, {
        url: 'https://files.example.com/notes.txt',
      });
      expect(refused).toMatchObject({ status: 403, json: { error: 'stopped_by_owner' } });
      expect(t.contacted).toEqual([]);
    });

    it('pulls from an allowed host, records only the host and inspects the bytes', async () => {
      const t = await setup();
      const pulled = await t.h.api('POST', '/artifacts/pull', t.manage, {
        url: 'https://files.example.com/notes.txt?sig=abc',
      });
      expect(pulled.status).toBe(201);
      expect(pulled.json.artifact).toMatchObject({
        status: 'ready',
        origin: 'pull',
        filename: 'notes.txt',
        mimeType: 'text/plain',
        sourceHost: 'files.example.com',
      });
      const html = await t.h.api('POST', '/artifacts/pull', t.manage, { url: 'https://files.example.com/page.html' });
      expect(html.json.artifact).toMatchObject({ status: 'quarantined', quarantineReason: 'active_content' });
      const elf = await t.h.api('POST', '/artifacts/pull', t.manage, { url: 'https://files.example.com/tool.bin' });
      expect(elf.json.error).toBe('artifact_refused');
      expect(await t.fixture.count()).toBe(2);
      expect(JSON.stringify(await auditRows(t.h, 'gateway.artifact.pull'))).not.toContain('sig=abc');
    });

    it('pulls for a service client only from the hosts its owner named', async () => {
      const t = await setup();
      const pull = async (agent_hosts: string[]) => {
        const token = await t.h.issuer.sign(
          {
            sub: 'aksvc_pull',
            client_id: 'aksvc_pull',
            principal_type: 'service',
            owner_type: 'user',
            owner_id: 'user-1',
            scope: MANAGE,
            agent_hosts,
          },
          { expiresIn: '60s' },
        );
        return t.h.api('POST', '/artifacts/pull', token, { url: 'https://files.example.com/notes.txt' });
      };
      const refused = await pull(['api.example.com']);
      expect(refused.json.error).toBe('transfer_host_not_allowed');
      expect(t.contacted).toEqual([]);
      expect((await pull(['files.example.com'])).status).toBe(201);
    });

    it('reports a pull whose row left pending before it settled, and removes its bytes', async () => {
      // A tenant purge that marks the new row deleted just before the settle statement runs.
      const purgeBeforeSettle = (db: SqlDatabase): SqlDatabase => {
        const inner = new WeakMap<SqlStatement, SqlStatement>();
        const wrap = (sql: string, statement: SqlStatement): SqlStatement => {
          const wrapped: SqlStatement = {
            bind: (...values) => wrap(sql, statement.bind(...values)),
            first: () => statement.first(),
            all: () => statement.all(),
            run: async () => {
              if (sql.trimStart().startsWith('UPDATE artifacts SET status = ?, quarantine_reason')) {
                await db.prepare("UPDATE artifacts SET status = 'deleted', expires_at = 0 WHERE origin = 'pull'").run();
              }
              return statement.run();
            },
          };
          inner.set(wrapped, statement);
          return wrapped;
        };
        return {
          prepare: (sql) => wrap(sql, db.prepare(sql)),
          batch: (statements) => db.batch(statements.map((statement) => inner.get(statement) ?? statement)),
        };
      };
      const t = await setup({}, { wrapDb: purgeBeforeSettle });
      const pulled = await t.h.api('POST', '/artifacts/pull', t.manage, { url: 'https://files.example.com/notes.txt' });
      expect(pulled.status).toBe(404);
      expect(pulled.json.error).toBe('artifact_not_found');
      expect(await t.fixture.count()).toBe(0);
      const audit = await auditRows(t.h, 'gateway.artifact.pull');
      expect(audit.map((row) => row.outcome)).toEqual(['error']);
      expect(audit[0]?.detail).toMatchObject({ reason: 'not_settled' });
    });

    it('refuses hosts off the allowlist, private destinations, redirects and oversized bodies', async () => {
      const t = await setup({ ARTIFACTS_MAX_BYTES: '1024' });
      const pull = (url: string) => t.h.api('POST', '/artifacts/pull', t.manage, { url });
      expect((await pull('https://evil.example.org/x')).json.error).toBe('transfer_host_not_allowed');
      expect((await pull('http://files.example.com/notes.txt')).json.error).toBe('transfer_host_not_allowed');
      expect((await pull('https://user:pw@files.example.com/notes.txt')).json.error).toBe('transfer_host_not_allowed');
      expect((await pull('https://files.example.com:8443/notes.txt')).json.error).toBe('transfer_host_not_allowed');
      // An allowed name that resolves to the metadata address is refused by the SSRF guard.
      const rebind = await pull('https://rebind.test/x');
      expect(rebind.status).toBe(502);
      expect(rebind.json.error).toBe('transfer_failed');
      // A redirect is never followed, so an allowed host cannot bounce the pull elsewhere.
      expect((await pull('https://files.example.com/moved')).json.error).toBe('transfer_failed');
      expect((await pull('https://files.example.com/large.bin')).json.error).toBe('artifact_too_large');
      expect(t.contacted).not.toContain('evil.example.org');
      expect(t.contacted).not.toContain('rebind.test');
      expect(await t.fixture.count()).toBe(0);
    });
  });

  it('keeps pulls public-only on a fetch without pinned egress, whatever UPSTREAM_ALLOW_PRIVATE_NETWORKS says', async () => {
    // A loopback instance with private upstreams allowed, resolving through DNS-over-HTTPS and
    // connecting through a plain fetch, as on Workers: the DoH answer is the only address check.
    const resource = 'http://127.0.0.1:8787/mcp';
    const addresses: Record<string, string> = { 'files.example.com': '93.184.216.34', 'nas.example.com': '10.0.0.7' };
    const doh = async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input);
      const address = addresses[url.searchParams.get('name') ?? ''];
      if (url.searchParams.get('type') !== 'A' || !address) return Response.json({ Status: 0, Answer: [] });
      return Response.json({ Status: 0, Answer: [{ type: 1, data: address }] });
    };
    const contacted: string[] = [];
    const t = await setup(
      {
        MCP_RESOURCE_URL: resource,
        UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true',
        ARTIFACTS_TRANSFER_HOSTS: 'files.example.com,nas.example.com',
      },
      {
        resolver: createDohResolver({ fetch: doh as typeof fetch }),
        // Serves every host, so only the destination guard can refuse the private one.
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          contacted.push(new URL(new Request(input, init).url).host);
          return new Response(TEXT, { headers: { 'content-type': 'text/plain' } });
        }) as typeof fetch,
      },
    );
    const bearer = await t.h.token(MANAGE, 'user-1', 'client-1', { aud: resource });
    const pull = async (url: string) => {
      const res = await t.h.fetchApp('http://127.0.0.1:8787/api/v1/artifacts/pull', {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      return { status: res.status, json: (await res.json()) as Payload };
    };

    expect((await pull('https://files.example.com/notes.txt')).status).toBe(201);
    const refused = await pull('https://nas.example.com/notes.txt');
    expect(refused.status).toBe(502);
    expect(refused.json.error).toBe('transfer_failed');
    expect(contacted).toEqual(['files.example.com']);
    expect(await t.fixture.count()).toBe(1);
  });

  it('refuses a transfer intent sealed for another principal of the same artifact', async () => {
    // A keyring generated for this run, so the test can seal intents the instance accepts.
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const keyring = JSON.stringify({ k1: key });
    const t = await setup({ DATA_ENCRYPTION_KEYS: keyring });
    const vault = createCredentialVault(await parseKeyring(keyring));
    const created = await t.create(t.manage, TEXT);
    const id = created.json.artifact.id as string;
    const row = await t.h.db
      .prepare('SELECT owner, client_id, grant_id FROM artifacts WHERE id = ?')
      .bind(id)
      .first<{ owner: string; client_id: string; grant_id: string | null }>();
    if (!row) throw new Error('the pending artifact is missing');
    const intentFor = async (principal: { owner: string; clientId: string; grantId: string | null }) =>
      sealIntent(vault, {
        v: 2,
        action: 'upload',
        artifactId: id,
        principal: await principalDigest(principal),
        aud: 'https://gw.test',
        exp: t.clock.now + 60_000,
        nonce: intentNonce(),
      });
    const upload = { url: created.json.upload.url };

    for (const other of [
      { owner: row.owner, clientId: 'client-2', grantId: row.grant_id },
      { owner: 'user-2', clientId: row.client_id, grantId: row.grant_id },
      { owner: row.owner, clientId: row.client_id, grantId: 'another-grant' },
    ]) {
      const refused = await t.put(upload, TEXT, { 'Artifact-Intent': await intentFor(other) });
      expect(refused.status).toBe(401);
      expect(refused.json?.error).toBe('invalid_intent');
    }
    expect(await t.fixture.count()).toBe(0);
    // The same intent sealed for the artifact's own principal is accepted.
    const own = { owner: row.owner, clientId: row.client_id, grantId: row.grant_id };
    expect((await t.put(upload, TEXT, { 'Artifact-Intent': await intentFor(own) })).status).toBe(200);
  });

  describe('finalize', () => {
    it('answers a duplicate finalize with the settled artifact and a reused intent with a conflict', async () => {
      const t = await setup();
      const { id, created } = await t.uploaded(TEXT);
      const [a, b] = await Promise.all([
        t.h.api('POST', `/artifacts/${id}/finalize`, t.manage),
        t.h.api('POST', `/artifacts/${id}/finalize`, t.manage),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect([a.json.alreadyFinalized, b.json.alreadyFinalized].sort()).toEqual([false, true]);
      const again = await t.h.api('POST', `/artifacts/${id}/finalize`, t.manage);
      expect(again.json).toMatchObject({ alreadyFinalized: true, artifact: { status: 'ready' } });
      const reused = await t.put(created.json.upload, TEXT);
      expect(reused.status).toBe(409);
      expect(reused.json?.error).toBe('artifact_upload_used');
      expect(await t.fixture.count()).toBe(1);
    });

    it('refuses to finalize before the upload, and when the stored bytes changed', async () => {
      const t = await setup();
      const created = await t.create(t.manage, TEXT);
      const early = await t.h.api('POST', `/artifacts/${created.json.artifact.id}/finalize`, t.manage);
      expect(early.json.error).toBe('artifact_not_uploaded');

      const { id } = await t.uploaded(TEXT);
      const row = await t.h.db.prepare('SELECT storage_key FROM artifacts WHERE id = ?').bind(id).first<Payload>();
      await t.fixture.storage.put(
        row?.storage_key,
        new TextEncoder().encode('swapped bytes!\n'),
        await sha256Hex(new TextEncoder().encode('swapped bytes!\n')),
      );
      const tampered = await t.h.api('POST', `/artifacts/${id}/finalize`, t.manage);
      expect(tampered.status).toBe(422);
      expect(tampered.json.error).toBe('artifact_integrity_failed');
      expect((await t.h.api('GET', `/artifacts/${id}`, t.manage)).status).toBe(404);
    });
  });

  describe('interrupted transfers', () => {
    it('refuses a short, long or digest-mismatched body and lets the same intent retry', async () => {
      const t = await setup();
      const created = await t.create(t.manage, TEXT);
      const upload = created.json.upload;
      expect((await t.put(upload, TEXT.slice(0, 5))).json?.error).toBe('artifact_size_mismatch');
      expect((await t.put(upload, new Uint8Array([...TEXT, 1]))).status).toBe(413);
      const wrong = new Uint8Array(TEXT.byteLength).fill(66);
      expect((await t.put(upload, wrong)).json?.error).toBe('artifact_digest_mismatch');
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(TEXT.slice(0, 4));
          controller.error(new Error('connection reset'));
        },
      });
      expect((await t.put(upload, broken)).status).toBe(500);
      expect(await t.fixture.count()).toBe(0);
      expect((await t.put(upload, TEXT)).status).toBe(200);
    });

    it('lets an abandoned upload expire, and the scheduled GC removes it with its bytes', async () => {
      const t = await setup();
      const abandoned = await t.create(t.manage, TEXT);
      const { id: deleted } = await t.ready(TEXT);
      await t.h.api('DELETE', `/artifacts/${deleted}`, t.manage);
      const { id: kept } = await t.ready(TEXT, { ttlSeconds: 3600 });
      t.clock.now += UPLOAD_INTENT_TTL_MS + 1;
      expect((await t.h.api('GET', `/artifacts/${abandoned.json.artifact.id}`, t.manage)).status).toBe(404);
      const rows = async () =>
        (await t.h.db.prepare('SELECT id FROM artifacts').all<{ id: string }>()).results.map((r) => r.id);
      expect((await rows()).length).toBe(3);
      const result = await runGc(t);
      expect(result.artifactsCollected).toBe(2);
      expect(await rows()).toEqual([kept]);
      expect(await t.fixture.count()).toBe(1);
    });

    it('defers the GC when the run cannot afford it, and runs it within the Workers Free budget', async () => {
      const t = await setup();
      await t.ready(TEXT, { ttlSeconds: 300 });
      t.clock.now += 300_001;
      const starved = await runGc(t, { queries: ARTIFACT_GC_COST.queries - 1, fetches: 50 });
      expect(starved.deferred).toContain('artifact_gc');
      expect(starved.artifactsCollected).toBeNull();
      expect(await t.fixture.count()).toBe(1);
      const free = await runGc(t, WORKERS_FREE_RUN_BUDGET);
      expect(free.deferred).not.toContain('artifact_gc');
      expect(free.artifactsCollected).toBe(1);
      expect(free.budgetRemaining.queries).toBeGreaterThanOrEqual(0);
      expect(free.budgetRemaining.fetches).toBeGreaterThanOrEqual(0);
      expect(await t.fixture.count()).toBe(0);
    });

    it('runs the GC first in the first quarter of each UTC hour, ahead of the other steps', async () => {
      const t = await setup();
      await t.ready(TEXT, { ttlSeconds: 300 });
      const hour = 60 * 60 * 1000;
      t.clock.now = Math.ceil(t.clock.now / hour) * hour + hour + 5 * 60 * 1000;
      const purge = scheduledPurgeCost(SCHEDULED_PURGE_AUDIT_ROUNDS, SCHEDULED_PURGE_COUNTER_ROUNDS);
      const first = await runGc(t, {
        queries: SCHEMA_CHECK_QUERIES + purge.queries + ARTIFACT_GC_COST.queries,
        fetches: purge.fetches + ARTIFACT_GC_COST.fetches,
      });
      expect(first.artifactsCollected).toBe(1);
      expect(first.deferred).toContain('refresh');
      expect(first.deferred).not.toContain('artifact_gc');
      expect(await t.fixture.count()).toBe(0);
    });

    it("marks a purged service tenant's artifacts deleted so the GC removes their bytes", async () => {
      const t = await setup();
      const { id } = await t.ready(TEXT);
      const other = await t.h.token(MANAGE, 'user-2');
      const kept = await t.create(other, TEXT);
      await t.h.db
        .prepare(
          'INSERT INTO service_tenants (subject, service_owner, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)',
        )
        .bind('user-1', null, 0, 0)
        .run();
      await t.h.db.prepare('DELETE FROM service_tenants WHERE subject = ?').bind('user-1').run();
      const statuses = await t.h.db
        .prepare('SELECT id, status FROM artifacts ORDER BY id')
        .all<{ id: string; status: string }>();
      expect(statuses.results.find((row) => row.id === id)?.status).toBe('deleted');
      expect(statuses.results.find((row) => row.id === kept.json.artifact.id)?.status).toBe('pending');
      expect((await t.h.api('GET', `/artifacts/${id}`, t.manage)).status).toBe(404);
      expect((await runGc(t)).artifactsCollected).toBe(1);
      expect(await t.fixture.count()).toBe(0);
    });
  });

  it('keeps tenants apart and charges quota per owner', async () => {
    const t = await setup({ ARTIFACTS_MAX_BYTES: String(32 * 1024 * 1024) });
    const big = 32 * 1024 * 1024;
    const perOwner = MAX_ARTIFACT_BYTES_PER_OWNER / big;
    for (let i = 0; i < perOwner; i++) {
      expect((await t.create(t.manage, TEXT, { size: big, sha256: undefined })).status).toBe(201);
    }
    const over = await t.create(t.manage, TEXT, { size: big, sha256: undefined });
    expect(over.status).toBe(409);
    expect(over.json.error).toBe('artifact_quota_exceeded');
    // Another owner's quota is untouched, and cannot see or use the first owner's artifacts.
    const other = await t.h.token(MANAGE, 'user-2');
    expect((await t.create(other, TEXT)).status).toBe(201);
    // Deleting frees quota.
    const first = (await t.h.api('GET', '/artifacts?limit=1', t.manage)).json.items[0].id;
    expect((await t.h.api('DELETE', `/artifacts/${first}`, t.manage)).status).toBe(204);
    expect((await t.create(t.manage, TEXT, { size: big, sha256: undefined })).status).toBe(201);
  });

  it('answers artifacts_unavailable while the feature is off', async () => {
    const t = await setup({ ARTIFACTS_ENABLED: 'false' });
    const off = await t.h.api('GET', '/artifacts', t.manage);
    expect(off.status).toBe(404);
    expect(off.json.error).toBe('artifacts_unavailable');
    const transfer = await t.h.fetchApp('https://gw.test/api/v1/artifact-transfers/x', { method: 'GET' });
    expect(transfer.status).toBe(404);
  });
});

/** One unbounded scheduled run of the harness's gateway module, with its storage. */
async function runGc(
  t: { h: Awaited<ReturnType<typeof createGatewayHarness>>; fixture: StorageFixture; clock: { now: number } },
  runBudget: RunCost = UNBOUNDED_RUN_BUDGET,
) {
  const config = parseConfig(
    {
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      OAUTH_ISSUER: 'https://issuer.test',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      ARTIFACTS_ENABLED: 'true',
    },
    { version: 'test' },
  );
  const module = createGatewayModule({ now: () => t.clock.now, resolver: stubResolver });
  return module.runScheduled(
    {
      config,
      db: t.h.db,
      audit: sqlAuditSink(t.h.db),
      authenticate: async () => new Response(null, { status: 401 }),
      artifactStorage: t.fixture.storage,
    },
    { runBudget, limit: 1 },
  );
}
