import { afterEach, describe, expect, it } from 'vitest';
import {
  artifactMimeType,
  classifyResult,
  DEFAULT_MAX_INLINE_RESULT_BYTES,
  parseContentType,
  planResult,
  storeBinaryResult,
} from '../../src/apivault/binary-result.js';
import { INTENT_HEADER } from '../../src/artifacts/artifact-intents.js';
import { type ArtifactService, createArtifactService, sha256Hex } from '../../src/artifacts/artifact-service.js';
import { findOwnedArtifact } from '../../src/artifacts/artifact-store.js';
import { sqlAuditSink } from '../../src/audit/audit.js';
import type { Principal } from '../../src/auth/principal.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ownerScope } from '../../src/store/owner-scope.js';
import { ensureSchema } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { STORAGE_FIXTURES, type StorageFixture } from '../artifacts/artifact-fixtures.js';
import { KEYRING } from '../gateway/gateway-harness.js';

const encode = (text: string) => new TextEncoder().encode(text);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 1, 2, 3]);
const PDF = encode('%PDF-1.7\n%binary\n');
const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 8, 0]);
const BINARY = new Uint8Array([0, 1, 2, 3, 0xff, 0xfe, 0x80, 0x81]);

describe('parseContentType', () => {
  it.each([
    ['application/json', { mediaType: 'application/json' }],
    ['Application/JSON; charset="UTF-8"', { mediaType: 'application/json', charset: 'utf-8' }],
    ['text/plain;charset=iso-8859-1', { mediaType: 'text/plain', charset: 'iso-8859-1' }],
    ['image/png', { mediaType: 'image/png' }],
  ])('%s', (header, expected) => {
    expect(parseContentType(header)).toEqual(expected);
  });

  it.each([null, '', 'json', 'a/b/c', 'te xt/plain', 'x'.repeat(2000)])('refuses %j', (header) => {
    expect(parseContentType(header)).toBeNull();
  });
});

describe('classifyResult', () => {
  it.each([
    ['application/json', encode('{"a":[1,2]}'), 'json'],
    ['application/problem+json', encode('{"title":"x"}'), 'json'],
    ['application/json', encode('{"a":'), 'text'],
    [null, encode('[1, 2, 3]'), 'json'],
    [null, encode('hello'), 'text'],
    [null, BINARY, 'binary'],
    ['text/plain; charset=utf-8', encode('héllo\n\tworld'), 'text'],
    ['text/csv', encode('a,b\n1,2\n'), 'text'],
    ['application/xml', encode('<a/>'), 'text'],
    ['text/plain', BINARY, 'binary'],
    ['text/plain', encode('nul\u0000inside'), 'binary'],
    ['text/plain; charset=shift_jis', encode('abc'), 'binary'],
    ['application/json', new Uint8Array([0x7b, 0xc3, 0x28, 0x7d]), 'binary'],
    ['image/png', PNG, 'binary'],
    ['application/pdf', PDF, 'binary'],
    ['application/octet-stream', encode('plain text'), 'binary'],
    ['application/zip', ZIP, 'binary'],
  ] as const)('%s %#', (contentType, bytes, kind) => {
    const result = classifyResult(contentType, bytes);
    expect(result.kind).toBe(kind);
    expect(result.bytes).toBe(bytes.byteLength);
  });
});

describe('planResult', () => {
  it('answers small JSON and text inline', () => {
    expect(planResult({ kind: 'json', mediaType: 'application/json', bytes: 10 })).toEqual({
      action: 'inline',
      kind: 'json',
    });
    expect(planResult({ kind: 'text', mediaType: 'text/plain', bytes: DEFAULT_MAX_INLINE_RESULT_BYTES })).toEqual({
      action: 'inline',
      kind: 'text',
    });
  });

  it('stores binary and oversized results as artifacts, and refuses past the binary cap', () => {
    expect(planResult({ kind: 'binary', mediaType: 'image/png', bytes: 10 })).toEqual({
      action: 'artifact',
      reason: 'binary',
      mimeType: 'image/png',
    });
    expect(planResult({ kind: 'json', mediaType: 'application/json', bytes: 200 }, { maxInlineBytes: 100 })).toEqual({
      action: 'artifact',
      reason: 'too_large',
      mimeType: 'application/json',
    });
    expect(planResult({ kind: 'binary', mediaType: null, bytes: 2000 }, { maxBinaryBytes: 1000 })).toEqual({
      action: 'refuse',
      reason: 'too_large',
      maxBytes: 1000,
    });
  });

  it('maps media types to the artifact types the service accepts', () => {
    expect(artifactMimeType({ kind: 'text', mediaType: 'text/csv', bytes: 1 })).toBe('text/csv');
    expect(artifactMimeType({ kind: 'text', mediaType: 'text/html', bytes: 1 })).toBe('text/plain');
    expect(artifactMimeType({ kind: 'json', mediaType: 'application/vnd.api+json', bytes: 1 })).toBe(
      'application/json',
    );
    expect(artifactMimeType({ kind: 'binary', mediaType: 'audio/mpeg', bytes: 1 })).toBe('application/octet-stream');
  });
});

const fixtures: StorageFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

const ORIGIN = 'https://gw.test';

function principal(subject = 'user-1'): Principal {
  return {
    subject,
    clientId: 'client-1',
    scopes: ['mcp:manage'],
    grantId: 'grant-1',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    kind: 'user',
  };
}

describe.each(STORAGE_FIXTURES)('storeBinaryResult on %s storage', (_name, makeFixture) => {
  async function setup(options: { maxBytes?: number; quota?: { maxCount: number; maxBytes: number } } = {}) {
    const fixture = await makeFixture();
    fixtures.push(fixture);
    const db = openNodeSqlite();
    await ensureSchema(db);
    const artifacts: ArtifactService = createArtifactService({
      db,
      vault: createCredentialVault(await parseKeyring(KEYRING)),
      storage: fixture.storage,
      audit: sqlAuditSink(db),
      now: () => Date.now(),
      origin: ORIGIN,
      maxBytes: options.maxBytes ?? 1024 * 1024,
      transferHosts: [],
      pullFetch: () => () => Promise.reject(new Error('no pulls in this test')),
      ...(options.quota ? { quota: options.quota } : {}),
    });
    const user = principal();
    return { artifacts, fixture, owner: { principal: user, scope: ownerScope(user.subject) } };
  }

  async function download(artifacts: ArtifactService, url: string, headers: Record<string, string>) {
    const id = url.split('/').pop() as string;
    const opened = await artifacts.openDownload(id, new Request(url, { headers }));
    return new Uint8Array(await new Response(opened.body).arrayBuffer());
  }

  it('stores a binary result and issues an authorized download of the same bytes', async () => {
    const { artifacts, owner } = await setup();
    const result = await storeBinaryResult(artifacts, owner, PNG, {
      secrets: [],
      contentType: 'image/png',
      filename: 'chart.png',
    });
    if (!result.ok) throw new Error(result.message);
    expect(result).toMatchObject({ bytes: PNG.byteLength, contentType: 'image/png', sha256: await sha256Hex(PNG) });
    expect(result.downloadUrl).toBe(`${ORIGIN}/api/v1/artifact-transfers/${result.artifactId}`);
    expect(result.download?.headers[INTENT_HEADER]).toBeTruthy();
    const bytes = await download(artifacts, result.downloadUrl as string, result.download?.headers ?? {});
    expect(bytes).toEqual(PNG);
    // Without the intent header the download is refused.
    await expect(download(artifacts, result.downloadUrl as string, {})).rejects.toMatchObject({
      code: 'invalid_intent',
    });
  });

  it('stores an oversized JSON result under its type and falls back to octet-stream on a mismatch', async () => {
    const { artifacts, owner } = await setup();
    const body = encode(JSON.stringify({ rows: Array.from({ length: 100 }, (_, i) => i) }));
    const json = await storeBinaryResult(artifacts, owner, body, { secrets: [], contentType: 'application/json' });
    expect(json).toMatchObject({ ok: true, contentType: 'application/json' });
    const lying = await storeBinaryResult(artifacts, owner, BINARY, {
      secrets: [],
      contentType: 'image/png',
      filename: '../../etc/passwd',
    });
    expect(lying).toMatchObject({ ok: true, contentType: 'application/octet-stream' });
    if (!lying.ok) throw new Error(lying.message);
    const record = await findOwnedArtifact(artifacts.deps.db, owner.principal.subject, lying.artifactId, Date.now());
    if (!record) throw new Error('artifact missing');
    const view = await artifacts.view(record);
    expect(view.filename).toBe('result.bin');
  });

  it('refuses when artifacts are disabled', async () => {
    const { owner } = await setup();
    expect(await storeBinaryResult(undefined, owner, PNG, { secrets: [], contentType: 'image/png' })).toMatchObject({
      ok: false,
      code: 'artifacts_disabled',
    });
  });

  it('refuses past the binary cap and the service limit without storing anything', async () => {
    const { artifacts, owner, fixture } = await setup({ maxBytes: 64 });
    const big = new Uint8Array(100).fill(1);
    expect(await storeBinaryResult(artifacts, owner, big, { secrets: [], contentType: null })).toMatchObject({
      ok: false,
      code: 'binary_too_large',
      maxBytes: 64,
    });
    expect(
      await storeBinaryResult(artifacts, owner, PNG, { secrets: [], contentType: 'image/png', maxBytes: 4 }),
    ).toMatchObject({
      ok: false,
      code: 'binary_too_large',
      maxBytes: 4,
    });
    expect(await fixture.count()).toBe(0);
  });

  it('refuses over quota', async () => {
    const { artifacts, owner } = await setup({ quota: { maxCount: 1, maxBytes: 1024 * 1024 } });
    expect((await storeBinaryResult(artifacts, owner, PNG, { secrets: [], contentType: 'image/png' })).ok).toBe(true);
    expect(
      await storeBinaryResult(artifacts, owner, PDF, { secrets: [], contentType: 'application/pdf' }),
    ).toMatchObject({
      ok: false,
      code: 'artifact_quota_exceeded',
    });
  });

  it('refuses executables and archives, keeping no bytes and releasing the quota', async () => {
    const { artifacts, owner, fixture } = await setup();
    expect(
      await storeBinaryResult(artifacts, owner, ELF, { secrets: [], contentType: 'application/octet-stream' }),
    ).toMatchObject({
      ok: false,
      code: 'artifact_refused',
    });
    expect(
      await storeBinaryResult(artifacts, owner, ZIP, { secrets: [], contentType: 'application/zip' }),
    ).toMatchObject({
      ok: false,
      code: 'artifact_quarantined',
      quarantineReason: 'archive',
    });
    expect(await artifacts.usage(owner.scope)).toEqual({ count: 0, bytes: 0 });
    // The quarantined bytes are deleted with their row (collected later), never served.
    await artifacts.collect(10);
    expect(await fixture.count()).toBe(0);
  });

  it('refuses bytes that hold a secret in any form, storing nothing', async () => {
    const { artifacts, owner, fixture } = await setup();
    const secret = 'canary-sk+7f3a~9c/2e=1b4d6f80';
    const escaped = Array.from(secret, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    const bodies = [
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...new TextEncoder().encode(`k=${secret}`)]),
      new TextEncoder().encode(`{"token":"${escaped}"}`),
      new TextEncoder().encode(`token=${btoa(secret)} \u00e9`),
    ];
    for (const bytes of bodies) {
      expect(await storeBinaryResult(artifacts, owner, bytes, { secrets: [secret], contentType: null })).toMatchObject({
        ok: false,
        code: 'redacted',
      });
    }
    expect(await fixture.count()).toBe(0);
    expect(await artifacts.usage(owner.scope)).toEqual({ count: 0, bytes: 0 });
  });
});
