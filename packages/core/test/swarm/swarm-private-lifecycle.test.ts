import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFsArtifactStorage } from '../../src/artifacts/fs-storage.js';
import { SWARM_MODEL_PRESET } from '../../src/swarm/limits.js';
import { payload } from '../gateway/gateway-harness.js';
import { APPROVED_PRESET, CONSOLE, FINISH, SWARM_ON, text } from './swarm-harness.js';
import { createSurface, WORK } from './swarm-surface-harness.js';

const DAY = 86_400_000;
const WINDOW = 5 * 60_000;
const PATCH = { kind: 'patch', mediaType: 'text/x-diff', content: text('+ export\n') } as const;
const LOG = { kind: 'log', mediaType: 'text/plain', content: text('test log\n') } as const;
const SETTINGS = {
  ...SWARM_ON,
  ARTIFACTS_ENABLED: 'true',
  SWARM_PRIVATE_EXPORT_MINUTES: '5',
  SWARM_LOG_RETENTION_DAYS: '1',
  SWARM_FILE_RETENTION_DAYS: '2',
};

/** Only the executor and the runtime file port are scripted. Go through HTTP, SQLite and the
 * Node storage adapter. Count real files, including any the database no longer references. */
async function setup(mode: 'private' | 'running' | 'standard' = 'private') {
  const root = mkdtempSync(join(tmpdir(), 'swarm-content-'));
  onTestFinished(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });
  // Artifact links and the Swarm module must see exactly the same clock.
  vi.useFakeTimers({ toFake: ['Date'] });
  const storage = await createFsArtifactStorage(root);
  // The Node adapter keeps one directory per two-character prefix.
  const count = () => readdirSync(root).flatMap((prefix) => readdirSync(join(root, prefix))).length;
  const s = await createSurface(
    SETTINGS,
    APPROVED_PRESET,
    mode === 'running' ? [{ do: 'hang' }] : FINISH,
    storage,
    mode === 'standard' ? [PATCH, LOG] : [PATCH],
  );
  // Let the file and link expire before the user session itself.
  s.owner = await s.issuer.sign({ scope: 'swarm:read swarm:manage', client_id: CONSOLE }, { expiresIn: '3d' });
  s.agent = await s.issuer.sign({ scope: 'swarm:read swarm:run' }, { expiresIn: '3d' });
  const client = await s.mcp(
    await s.issuer.sign({ scope: 'mcp:discover mcp:invoke swarm:read swarm:run' }, { expiresIn: '3d' }),
  );
  onTestFinished(() => client.close());
  const retrieve = (artifactId: string) =>
    client.callTool({ name: 'artifact_get', arguments: { artifactId, includeDownload: true } });
  const signed = async (artifactId: string) => {
    const got = await retrieve(artifactId);
    expect(got.isError).not.toBe(true);
    const { download } = payload(got);
    return () => s.fetchApp(download.url, { headers: download.headers ?? {} });
  };
  const work = { ...WORK, privacy: 'private', files: [] as string[] };
  if (mode !== 'standard') {
    const bytes = text('a,b\n1,2\n');
    const { upload, artifact } = payload(
      await client.callTool({
        name: 'artifact_create_upload',
        arguments: { filename: 'input.csv', mimeType: 'text/csv', size: bytes.byteLength },
      }),
    );
    const put = await s.fetchApp(upload.url, { method: 'PUT', headers: upload.headers, body: bytes });
    expect(put.ok).toBe(true);
    expect(
      (await client.callTool({ name: 'artifact_finalize', arguments: { artifactId: artifact.id } })).isError,
    ).not.toBe(true);
    work.files.push(artifact.id);
  }
  const runId = await s.started(mode === 'standard' ? WORK : work);
  const path = `/swarm/runs/${runId}`;
  const read = async (suffix: string) => {
    const response = await s.api('GET', path + suffix, s.owner);
    expect(response.status).toBe(200);
    return response.json;
  };
  const status = () => read('');
  const result = () => read('/result');
  const deletionAudit = async () =>
    (
      await s.db
        .prepare("SELECT outcome FROM audit_events WHERE target = ? AND action = 'swarm.run.content_deleted'")
        .bind(runId)
        .all()
    ).results;
  const download = (id: string, token = s.owner) =>
    s.fetchApp(`https://gw.test/api/v1${path}/files/${id}`, {
      headers: { host: 'gw.test', authorization: `Bearer ${token}` },
    });
  const advance = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    await s.later(0);
  };
  const settle = async () => {
    let run = await status();
    for (let i = 0; i < 6 && run.content.state !== 'deleted'; i++) run = await status();
    expect(run).toMatchObject({
      goal: 'Deleted',
      assignments: [],
      content: { state: 'deleted', availableUntil: null },
    });
    expect(await deletionAudit()).toEqual([{ outcome: 'success' }]);
    expect(count()).toBe(0);
    expect((await s.api('GET', `${path}/events`, s.owner)).status).toBe(410);
    const after = await result();
    expect(after).not.toHaveProperty('filesUrl');
    expect(JSON.stringify(after)).not.toMatch(/input\.csv|Three sources agree|Compare three sources/);
    // Deleting the runtime copy can take a separate step after the gateway files.
    return status();
  };
  if (mode !== 'standard') expect(s.runFiles.inputs.has(runId)).toBe(true);
  await advance(3_000);
  return {
    ...s,
    runId,
    path,
    work,
    storage,
    count,
    signed,
    retrieve,
    status,
    result,
    download,
    advance,
    settle,
    deletionAudit,
  };
}

describe('Swarm file lifetimes through the gateway', () => {
  it('rejects private work before handoff with the shipped preset', async () => {
    const s = await createSurface(SETTINGS, SWARM_MODEL_PRESET);
    const start = await s.api('POST', '/swarm/runs', s.agent, { ...WORK, privacy: 'private' });
    expect([start.status, start.json.error]).toEqual([409, 'private_unavailable']);
    expect(s.link.state.submitted).toHaveLength(0);
  });

  it('exports the private input and patch until the deadline, then erases both and keeps accounting', async () => {
    const s = await setup();
    const { files, content } = await s.result();
    const deadline = Date.now() + WINDOW;
    expect(content).toMatchObject({ state: 'available', availableUntil: deadline });
    expect(files).toMatchObject([
      { direction: 'input', state: 'ready', expiresAt: deadline },
      { kind: 'patch', state: 'ready', expiresAt: deadline },
    ]);
    expect((await s.status()).content.runtimeDeletion).toMatchObject({
      confirmed: true,
      areas: { files: { state: 'deleted' } },
    });
    expect(s.runFiles.inputs.has(s.runId)).toBe(false);
    expect(s.count()).toBe(2);
    const patch = files[1].artifactId;
    const stranger = await s.token('swarm:read swarm:manage', 'user-2', CONSOLE);
    expect((await s.download(patch, stranger)).status).toBe(404);
    await s.advance(WINDOW - 10_000);
    const inputLink = await s.signed(files[0].artifactId);
    const patchLink = await s.signed(patch);
    expect(await (await inputLink()).text()).toBe('a,b\n1,2\n');
    expect(await (await patchLink()).text()).toBe('+ export\n');
    expect(await (await s.download(patch)).text()).toBe('+ export\n');
    await s.advance(10_000);
    // Even before the first read that can trigger cleanup.
    expect((await inputLink()).status).toBe(401);
    expect((await patchLink()).status).toBe(401);
    expect((await s.retrieve(patch)).isError).toBe(true);
    expect((await s.download(patch)).status).toBe(410);
    expect(await s.settle()).toMatchObject({ state: 'completed', spend: { chargedMicros: 30_000 } });
    const replay = await s.api('POST', '/swarm/runs', s.agent, s.work);
    expect(replay.json).toMatchObject({ replayed: true, run: { runId: s.runId } });
    expect(s.link.state.submitted).toHaveLength(1);
  });

  it('withdraws access on purge and retries storage deletion before reporting success', async () => {
    const s = await setup();
    const { files } = await s.result();
    const patch = files[1].artifactId;
    const link = await s.signed(patch);
    const failure = vi.spyOn(s.storage, 'delete').mockResolvedValue(undefined);
    const purged = await s.api('POST', `${s.path}/commands`, s.agent, { action: 'purge' });
    expect(purged.json.content.state).toBe('deleting');
    expect(s.count()).toBe(2);
    expect((await link()).status).toBe(401);
    expect((await s.download(patch)).status).toBe(410);
    expect((await s.status()).content.state).toBe('deleting');
    expect(failure).toHaveBeenCalled();
    expect(await s.deletionAudit()).toHaveLength(0);
    failure.mockRestore();
    await s.advance(60_000);
    await s.settle();
  });

  it.each(['cancel', 'revoke'])('deletes private input without an export window on %s during work', async (action) => {
    const s = await setup('running');
    const input = await s.signed(s.work.files[0] ?? '');
    expect(s.count()).toBe(1);
    const response =
      action === 'cancel'
        ? await s.api('POST', `${s.path}/commands`, s.agent, { action })
        : await s.api('POST', '/swarm/clients/client-1/revoke', s.owner, {});
    expect(response.status).toBe(200);
    await s.advance(60_000);
    const run = await s.settle();
    expect(run).toMatchObject({
      state: 'cancelled',
      content: { availableUntil: null, runtimeDeletion: { confirmed: true } },
    });
    expect((await input()).status).toBe(401);
    expect(s.runFiles.inputs.has(s.runId)).toBe(false);
  });

  it('revokes the client link to a completed private run while the owner can still export', async () => {
    const s = await setup();
    const { files } = await s.result();
    const patch = files[1].artifactId;
    const link = await s.signed(patch);
    expect(await (await link()).text()).toBe('+ export\n');
    expect((await s.api('POST', '/swarm/clients/client-1/revoke', s.owner, {})).status).toBe(200);
    expect((await link()).status).toBe(401);
    expect((await s.retrieve(patch)).isError).toBe(true);
    const blocked = await s.api('GET', `${s.path}/result`, s.agent);
    expect([blocked.status, blocked.json.error]).toEqual([403, 'access_revoked']);
    expect(await (await s.download(patch)).text()).toBe('+ export\n');
    await s.advance(WINDOW);
    await s.settle();
  });

  it('honors separate log and file lifetimes for standard runs', async () => {
    const s = await setup('standard');
    const { files, content } = await s.result();
    expect(content.availableUntil).toBe(Date.now() + 2 * DAY);
    const log = files.find((f: { kind: string }) => f.kind === 'log');
    const patch = files.find((f: { kind: string }) => f.kind === 'patch');
    expect(log.expiresAt).toBe(Date.now() + DAY);
    expect(patch.expiresAt).toBe(content.availableUntil);
    expect(await (await s.download(log.artifactId)).text()).toBe('test log\n');
    expect(s.count()).toBe(2);
    await s.advance(DAY);
    expect((await s.status()).content.state).toBe('available');
    expect(s.count()).toBe(1);
    expect((await s.download(log.artifactId)).status).toBe(404);
    expect(await (await s.download(patch.artifactId)).text()).toBe('+ export\n');
    await s.advance(DAY);
    expect(await s.settle()).toMatchObject({ state: 'completed', spend: { chargedMicros: 30_000 } });
  });
});
