import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/artifacts/artifact-service.js';
import { FILES_EXTENSION_ID } from '../../src/modules/gateway/artifact-file-meta.js';
import { createGatewayHarness, type Payload, payload } from '../gateway/gateway-harness.js';
import { RESOURCE, rpc } from '../helpers.js';
import { r2Fixture, type StorageFixture } from './artifact-fixtures.js';

const AGENT = 'mcp:discover mcp:invoke';
const TEXT = new TextEncoder().encode('hello from an agent\n');
const UPLOADS = { extensions: { [FILES_EXTENSION_ID]: { upload: {}, download: {} } } };

const fixtures: StorageFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

async function setup(env: Record<string, string> = {}, clock?: { now: number }) {
  const fixture = r2Fixture();
  fixtures.push(fixture);
  const h = await createGatewayHarness(
    { ARTIFACTS_ENABLED: 'true', ...env },
    { rateLimits: { api_mutation: [], tool_call: [] }, ...(clock ? { now: () => clock.now } : {}) },
    { artifactStorage: fixture.storage },
  );
  const agent = await h.token(AGENT, 'user-1', 'client-1', { grant_id: 'grant-1' });
  return { h, fixture, agent };
}

type Harness = Awaited<ReturnType<typeof setup>>['h'];

/** One JSON-RPC request on the 2026-07-28 wire, the client's capabilities in the request envelope. */
async function modern(
  h: Harness,
  token: string,
  method: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown> = {},
): Promise<Payload> {
  const request = rpc(method, {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    },
  });
  const res = await h.fetchApp(RESOURCE, {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
    },
  });
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .at(-1)
    : text;
  return JSON.parse(json ?? '{}') as Payload;
}

async function putBytes(h: Harness, target: Payload, bytes: Uint8Array): Promise<number> {
  const res = await h.fetchApp(target.url, { method: 'PUT', headers: target.headers, body: new Uint8Array(bytes) });
  await res.text();
  return res.status;
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function base64Url(hex: string): string {
  const bytes = hex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [];
  return base64(new Uint8Array(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('artifact MCP tools', () => {
  it('lists the tools only while the feature is on, changes only with mcp:invoke', async () => {
    const off = await setup({ ARTIFACTS_ENABLED: 'false' });
    const offTools = (await (await off.h.mcp(off.agent)).listTools()).tools.map((tool) => tool.name);
    expect(offTools.filter((name) => name.startsWith('artifact_'))).toEqual([]);

    // Every tool listed: which of them an owner's own listing holds depends on their setup (ADR 0086).
    const on = await setup({ GATEWAY_LIST_ALL_TOOLS: 'true' });
    const names = (await (await on.h.mcp(on.agent)).listTools()).tools.map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('artifact_')).sort()).toEqual([
      'artifact_create_upload',
      'artifact_finalize',
      'artifact_get',
      'artifact_list',
      'artifact_pull',
    ]);
    const reader = await on.h.token('mcp:discover', 'user-1', 'client-1', { grant_id: 'grant-1' });
    const readerNames = (await (await on.h.mcp(reader)).listTools()).tools.map((tool) => tool.name);
    expect(readerNames.filter((name) => name.startsWith('artifact_')).sort()).toEqual([
      'artifact_get',
      'artifact_list',
    ]);
  });

  it('moves bytes over the transfer routes and answers metadata with a resource link, never bytes', async () => {
    const { h, agent } = await setup();
    const client = await h.mcp(agent);
    const created = await client.callTool({
      name: 'artifact_create_upload',
      arguments: {
        filename: 'notes.txt',
        mimeType: 'text/plain',
        size: TEXT.byteLength,
        sha256: await sha256Hex(TEXT),
      },
    });
    expect(created.isError).toBeFalsy();
    const { artifact, upload } = payload(created);
    expect(upload.headers).toHaveProperty(['Artifact-Intent']);
    expect(await putBytes(h, upload, TEXT)).toBe(200);

    const finalized = await client.callTool({ name: 'artifact_finalize', arguments: { artifactId: artifact.id } });
    expect(payload(finalized).artifact.status).toBe('ready');
    const link = (finalized.content as Payload[]).find((item) => item.type === 'resource_link');
    expect(link).toMatchObject({
      uri: `agentkit-mcp://gateway/artifacts/${artifact.id}`,
      name: 'notes.txt',
      mimeType: 'text/plain',
      size: TEXT.byteLength,
    });
    const again = await client.callTool({ name: 'artifact_finalize', arguments: { artifactId: artifact.id } });
    expect(payload(again).alreadyFinalized).toBe(true);

    const got = await client.callTool({
      name: 'artifact_get',
      arguments: { artifactId: artifact.id, includeDownload: true },
    });
    const { download } = payload(got);
    expect(download.method).toBe('GET');
    // Neither the result nor the resource carries the bytes, plain or encoded.
    const serialized = JSON.stringify(got);
    expect(serialized).not.toContain('hello from an agent');
    expect(serialized).not.toContain(base64(TEXT).slice(0, 16));
    expect(got._meta).toBeUndefined();
    const served = await h.fetchApp(download.url, { headers: download.headers });
    expect(await served.text()).toBe('hello from an agent\n');

    const read = await client.readResource({ uri: link?.uri });
    const contents = read.contents[0] as Payload;
    expect(contents.mimeType).toBe('application/json');
    expect(JSON.parse(contents.text).artifact).toMatchObject({ id: artifact.id, status: 'ready' });
    expect(contents.text).not.toContain('hello from an agent');

    const listed = await client.callTool({ name: 'artifact_list', arguments: {} });
    expect(payload(listed)).toMatchObject({ total: 1, nextOffset: null });
  });

  it('transfers for a principal with very long subject, client and grant ids', async () => {
    const { h } = await setup({ MCP_FILE_TRANSFER_ENABLED: 'true' });
    // Each claim alone is longer than the longest intent the transfer routes accept.
    const long = (prefix: string) => `${prefix}-${'x'.repeat(3000)}`;
    const agent = await h.token(AGENT, long('user'), long('client'), { grant_id: long('grant') });
    const client = await h.mcp(agent);
    const created = await client.callTool({
      name: 'artifact_create_upload',
      arguments: { filename: 'notes.txt', mimeType: 'text/plain', size: TEXT.byteLength },
    });
    const { artifact, upload } = payload(created);
    expect((upload.headers['Artifact-Intent'] as string).length).toBeLessThan(1024);
    expect(await putBytes(h, upload, TEXT)).toBe(200);
    await client.callTool({ name: 'artifact_finalize', arguments: { artifactId: artifact.id } });
    const got = await client.callTool({
      name: 'artifact_get',
      arguments: { artifactId: artifact.id, includeDownload: true },
    });
    const { download } = payload(got);
    const served = await h.fetchApp(download.url, { headers: download.headers });
    expect(await served.text()).toBe('hello from an agent\n');
    await client.close();

    // The extension's requestState binds the same principal at a fixed size too.
    const args = { file: { id: 'f1', name: 'notes.txt', mimeType: 'text/plain', size: TEXT.byteLength } };
    const first = await modern(h, agent, 'tools/call', { name: 'artifact_upload', arguments: args }, UPLOADS);
    expect(first.result.resultType).toBe('upload_required');
    expect(await putBytes(h, first.result.uploads[0], TEXT)).toBe(200);
    const retry = await modern(
      h,
      agent,
      'tools/call',
      { name: 'artifact_upload', arguments: args, requestState: first.result.requestState },
      UPLOADS,
    );
    expect(payload(retry.result).artifact).toMatchObject({ status: 'ready' });
    // A principal differing only in its grant cannot redeem that intent's artifact.
    const other = await h.token(AGENT, long('user'), long('client'), { grant_id: `${long('grant')}y` });
    const stolen = await modern(
      h,
      other,
      'tools/call',
      { name: 'artifact_upload', arguments: args, requestState: first.result.requestState },
      UPLOADS,
    );
    expect(stolen.error.code).toBe(ProtocolErrorCode.InvalidParams);
  });

  it("hides an artifact from another client and grant of the same owner, not from the owner's console", async () => {
    const { h, agent } = await setup();
    const created = payload(
      await (await h.mcp(agent)).callTool({
        name: 'artifact_create_upload',
        arguments: { filename: 'notes.txt', mimeType: 'text/plain', size: TEXT.byteLength },
      }),
    );
    const id = created.artifact.id as string;
    for (const other of [
      await h.token(AGENT, 'user-1', 'client-2', { grant_id: 'grant-2' }),
      await h.token(AGENT, 'user-1', 'client-1', { grant_id: 'grant-9' }),
      await h.token(AGENT, 'user-2', 'client-1', { grant_id: 'grant-1' }),
    ]) {
      const client = await h.mcp(other);
      const got = await client.callTool({ name: 'artifact_get', arguments: { artifactId: id } });
      expect(got.isError).toBe(true);
      expect(payload(got).error.code).toBe('artifact_not_found');
      const finalize = await client.callTool({ name: 'artifact_finalize', arguments: { artifactId: id } });
      expect(payload(finalize).error.code).toBe('artifact_not_found');
      expect(payload(await client.callTool({ name: 'artifact_list', arguments: {} })).total).toBe(0);
      await expect(client.readResource({ uri: `agentkit-mcp://gateway/artifacts/${id}` })).rejects.toThrow();
    }
    const console = await h.token('mcp:manage', 'user-1', 'console');
    expect((await h.api('GET', `/artifacts/${id}`, console)).status).toBe(200);
  });
});

describe('draft MCP File Transfer extension', () => {
  const ENV = { MCP_FILE_TRANSFER_ENABLED: 'true' };

  it('is advertised only when its flag is on, with the file annotation on the upload tool', async () => {
    const off = await setup();
    const offDiscover = await modern(off.h, off.agent, 'server/discover', {});
    expect(offDiscover.result.capabilities.extensions ?? {}).not.toHaveProperty([FILES_EXTENSION_ID]);
    const offTools = await modern(off.h, off.agent, 'tools/list', {}, UPLOADS);
    expect(offTools.result.tools.map((tool: Payload) => tool.name)).not.toContain('artifact_upload');
    // The registry lists every extension it knows, so the capability document shows it as off.
    const offRegistry = await (await off.h.fetchApp('https://gw.test/api/v1/capabilities')).json();
    expect(offRegistry.extensions).toContainEqual(
      expect.objectContaining({ id: FILES_EXTENSION_ID, enabled: false, protocolVersions: [] }),
    );

    const { h, agent } = await setup(ENV);
    const discover = await modern(h, agent, 'server/discover', {});
    expect(discover.result.capabilities.extensions[FILES_EXTENSION_ID]).toEqual({
      upload: {},
      maxInlineBytes: 256 * 1024,
    });
    const tools = await modern(h, agent, 'tools/list', {}, UPLOADS);
    const upload = tools.result.tools.find((tool: Payload) => tool.name === 'artifact_upload');
    expect(upload.inputSchema.properties.file['x-mcp-file']).toMatchObject({ maxSize: 10 * 1024 * 1024 });
    expect(upload.inputSchema.properties.file['x-mcp-file'].accept).toContain('text/plain');
    const registry = await (await h.fetchApp('https://gw.test/api/v1/capabilities')).json();
    expect(registry.extensions).toContainEqual(
      expect.objectContaining({
        id: FILES_EXTENSION_ID,
        enabled: true,
        stage: 'experimental',
        negotiation: 'capabilities',
        protocolVersions: ['2026-07-28'],
        compatibilityTools: ['artifact_create_upload', 'artifact_finalize'],
        upstream: 'not-forwarded',
        condition: expect.stringContaining('MCP_FILE_TRANSFER_ENABLED'),
      }),
    );
  });

  it('is not advertised to a 2025-11-25 client, which uploads with the compatibility tools', async () => {
    const { h, agent } = await setup({ ...ENV, GATEWAY_LIST_ALL_TOOLS: 'true' });
    const init = rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: UPLOADS,
      clientInfo: { name: 'legacy', version: '1' },
    });
    const res = await h.fetchApp(RESOURCE, { ...init, headers: { ...init.headers, authorization: `Bearer ${agent}` } });
    const text = await res.text();
    const json = text.startsWith('{')
      ? text
      : (text
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice(6) ?? '{}');
    const answer = JSON.parse(json) as Payload;
    expect(answer.result.capabilities.extensions ?? {}).not.toHaveProperty([FILES_EXTENSION_ID]);
    const client = await h.mcp(agent);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['artifact_create_upload', 'artifact_finalize']));
    await client.close();
  });

  it('stores a small file sent inline at once', async () => {
    const { h, agent } = await setup(ENV);
    const answer = await modern(h, agent, 'tools/call', {
      name: 'artifact_upload',
      arguments: {
        file: { id: 'f1', name: 'notes.txt', mimeType: 'text/plain', size: TEXT.byteLength, data: base64(TEXT) },
      },
    });
    expect(answer.result.isError).toBeFalsy();
    expect(payload(answer.result).artifact).toMatchObject({ status: 'ready', size: TEXT.byteLength });
  });

  it('answers upload_required to a client that declared upload, then finalizes on the retry', async () => {
    const { h, agent } = await setup(ENV);
    const args = {
      file: {
        id: 'f1',
        name: 'notes.txt',
        mimeType: 'text/plain',
        size: TEXT.byteLength,
        digest: { algorithm: 'sha-256', value: base64Url(await sha256Hex(TEXT)) },
      },
    };
    const first = await modern(h, agent, 'tools/call', { name: 'artifact_upload', arguments: args }, UPLOADS);
    expect(first.result.resultType).toBe('upload_required');
    const [target] = first.result.uploads;
    expect(target).toMatchObject({ fileId: 'f1', method: 'PUT', credentials: 'omit' });
    expect(target.url).not.toContain('?');
    const requestState = first.result.requestState as string;

    // A retry before the upload is a tool error (the bytes have not arrived); one with other
    // arguments or a tampered state is refused with -32602.
    const early = await modern(
      h,
      agent,
      'tools/call',
      { name: 'artifact_upload', arguments: args, requestState },
      UPLOADS,
    );
    expect(early.result.isError).toBe(true);
    expect(payload(early.result).error.code).toBe('artifact_not_uploaded');
    const otherArgs = { file: { ...args.file, name: 'other.txt' } };
    const swapped = await modern(
      h,
      agent,
      'tools/call',
      { name: 'artifact_upload', arguments: otherArgs, requestState },
      UPLOADS,
    );
    expect(swapped.error.code).toBe(ProtocolErrorCode.InvalidParams);
    const tampered = await modern(
      h,
      agent,
      'tools/call',
      { name: 'artifact_upload', arguments: args, requestState: `${requestState.slice(0, -4)}AAAA` },
      UPLOADS,
    );
    expect(tampered.error.code).toBe(ProtocolErrorCode.InvalidParams);
    // Another client of the same owner cannot redeem the state.
    const stranger = await h.token(AGENT, 'user-1', 'client-2', { grant_id: 'grant-2' });
    const stolen = await modern(
      h,
      stranger,
      'tools/call',
      { name: 'artifact_upload', arguments: args, requestState },
      UPLOADS,
    );
    expect(stolen.error.code).toBe(ProtocolErrorCode.InvalidParams);

    expect(await putBytes(h, target, TEXT)).toBe(200);
    const retry = await modern(
      h,
      agent,
      'tools/call',
      { name: 'artifact_upload', arguments: args, requestState },
      UPLOADS,
    );
    const settled = payload(retry.result).artifact;
    expect(settled).toMatchObject({ status: 'ready', filename: 'notes.txt' });

    // A client that declared download gets the extension's download target on artifact_get.
    const got = await modern(
      h,
      agent,
      'tools/call',
      { name: 'artifact_get', arguments: { artifactId: settled.id, includeDownload: true } },
      UPLOADS,
    );
    const [download] = got.result._meta[FILES_EXTENSION_ID].downloads;
    expect(download).toMatchObject({
      name: 'notes.txt',
      mimeType: 'text/plain',
      size: TEXT.byteLength,
      credentials: 'omit',
      digest: { algorithm: 'sha-256', value: args.file.digest.value },
    });
    const served = await h.fetchApp(download.url, { headers: download.headers });
    expect(await served.text()).toBe('hello from an agent\n');
  });

  it('finalizes on a retry after an upload that completed near the end of its target', async () => {
    const clock = { now: Date.now() };
    const { h, agent } = await setup(ENV, clock);
    const args = { file: { id: 'f1', name: 'notes.txt', mimeType: 'text/plain', size: TEXT.byteLength } };
    const first = await modern(h, agent, 'tools/call', { name: 'artifact_upload', arguments: args }, UPLOADS);
    const [target] = first.result.uploads;
    clock.now = Date.parse(target.expiresAt) - 1000;
    expect(await putBytes(h, target, TEXT)).toBe(200);
    clock.now += 5 * 60 * 1000;
    const retry = await modern(
      h,
      agent,
      'tools/call',
      { name: 'artifact_upload', arguments: args, requestState: first.result.requestState },
      UPLOADS,
    );
    expect(payload(retry.result).artifact).toMatchObject({ status: 'ready' });
  });

  it('answers -32021 to a client that did not declare upload, and a tool error to a file it cannot accept', async () => {
    const { h, agent } = await setup(ENV);
    const args = { file: { id: 'f1', name: 'notes.txt', mimeType: 'text/plain', size: TEXT.byteLength } };
    const missing = await modern(h, agent, 'tools/call', { name: 'artifact_upload', arguments: args });
    expect(missing.error.code).toBe(ProtocolErrorCode.MissingRequiredClientCapability);
    expect(missing.error.code).toBe(-32021);
    // An unknown draft revision counts as not declaring the extension.
    const future = { extensions: { [FILES_EXTENSION_ID]: { revision: '2099-01-01', upload: {} } } };
    const unknown = await modern(h, agent, 'tools/call', { name: 'artifact_upload', arguments: args }, future);
    expect(unknown.error.code).toBe(-32021);
    for (const [file, code] of [
      [{ ...args.file, mimeType: 'text/html' }, 'invalid_request'],
      [{ ...args.file, name: '../etc/passwd' }, 'invalid_request'],
      [{ ...args.file, size: 64 * 1024 * 1024 }, 'artifact_too_large'],
      [{ ...args.file, digest: { algorithm: 'sha-256', value: 'short' } }, 'invalid_request'],
      // Inline data that cannot be decoded, is null, or is over maxInlineBytes.
      [{ ...args.file, data: '%%%' }, 'invalid_request'],
      [{ ...args.file, data: null }, 'invalid_request'],
      [{ ...args.file, size: 300 * 1024, data: 'A'.repeat(400 * 1024) }, 'invalid_request'],
      // Inline data that fails its size or digest check.
      [{ ...args.file, data: base64(TEXT.slice(1)) }, 'artifact_size_mismatch'],
      [
        { ...args.file, data: base64(TEXT), digest: { algorithm: 'sha-256', value: base64Url('00'.repeat(32)) } },
        'artifact_digest_mismatch',
      ],
    ] as const) {
      const bad = await modern(h, agent, 'tools/call', { name: 'artifact_upload', arguments: { file } }, UPLOADS);
      expect(bad.error).toBeUndefined();
      expect(bad.result.isError).toBe(true);
      expect(payload(bad.result).error.code).toBe(code);
      expect(JSON.stringify(bad.result)).not.toContain('passwd');
    }
    // Arguments that do not match the tool's schema at all stay a JSON-RPC error.
    const malformed = await modern(
      h,
      agent,
      'tools/call',
      { name: 'artifact_upload', arguments: { file: { id: 'f1' } } },
      UPLOADS,
    );
    expect(malformed.error.code).toBe(ProtocolErrorCode.InvalidParams);
    const executable = await modern(h, agent, 'tools/call', {
      name: 'artifact_upload',
      arguments: {
        file: {
          id: 'f1',
          mimeType: 'application/octet-stream',
          size: 5,
          data: base64(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2])),
        },
      },
    });
    expect(executable.result.isError).toBe(true);
    expect(payload(executable.result).error.code).toBe('artifact_refused');
  });

  it('stores an empty file at once, never sending it out of band, whatever the client declared', async () => {
    const { h, agent } = await setup(ENV);
    const emptyDigest = base64Url(await sha256Hex(new Uint8Array(0)));
    for (const [file, capabilities] of [
      [{ id: 'f1', name: 'empty.txt', mimeType: 'text/plain', size: 0 }, {}],
      [{ id: 'f1', name: 'empty.txt', mimeType: 'text/plain', size: 0 }, UPLOADS],
      [{ id: 'f1', name: 'empty.txt', mimeType: 'text/plain', size: 0, data: '' }, {}],
      [
        {
          id: 'f1',
          name: 'empty.txt',
          mimeType: 'text/plain',
          size: 0,
          digest: { algorithm: 'sha-256', value: emptyDigest },
        },
        {},
      ],
    ] as const) {
      const answer = await modern(
        h,
        agent,
        'tools/call',
        { name: 'artifact_upload', arguments: { file } },
        capabilities,
      );
      expect(answer.error).toBeUndefined();
      expect(answer.result.resultType ?? 'complete').toBe('complete');
      expect(answer.result.isError).toBeFalsy();
      expect(payload(answer.result).artifact).toMatchObject({ status: 'ready', size: 0, uploaded: true });
    }
    // An empty file is still checked against a digest it declares.
    const wrong = await modern(h, agent, 'tools/call', {
      name: 'artifact_upload',
      arguments: {
        file: {
          id: 'f1',
          mimeType: 'text/plain',
          size: 0,
          digest: { algorithm: 'sha-256', value: base64Url('00'.repeat(32)) },
        },
      },
    });
    expect(wrong.result.isError).toBe(true);
    expect(payload(wrong.result).error.code).toBe('artifact_digest_mismatch');
  });

  it('releases the reservation of inline bytes that fail their checks at once', async () => {
    const { h, agent } = await setup(ENV);
    const failed = await modern(h, agent, 'tools/call', {
      name: 'artifact_upload',
      arguments: {
        file: {
          id: 'f1',
          mimeType: 'text/plain',
          size: TEXT.byteLength,
          data: base64(TEXT),
          digest: { algorithm: 'sha-256', value: base64Url('00'.repeat(32)) },
        },
      },
    });
    expect(payload(failed.result).error.code).toBe('artifact_digest_mismatch');
    const { results } = await h.db.prepare('SELECT status FROM artifacts').all<{ status: string }>();
    expect(results.map((row) => row.status)).toEqual(['deleted']);
    const usage = await h.api('GET', '/artifacts', await h.token('mcp:manage', 'user-1', 'console'));
    expect(usage.json.usage).toMatchObject({ count: 0, bytes: 0 });
  });
});
