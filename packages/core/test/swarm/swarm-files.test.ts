import { CONTRACT_LIMITS, swarmError } from '@agentkit-mcp/swarm';
import { exampleAssignment } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it, vi } from 'vitest';
import { findArtifactForPrincipal, findOwnedArtifact } from '../../src/artifacts/artifact-store.js';
import { ensureSchema } from '../../src/store/sql.js';
import { DEFAULT_RETENTION, SWARM_CONTENT_COST, SWARM_LIMITS, SWARM_RUN_COST } from '../../src/swarm/limits.js';
import { countingDatabase } from '../gateway/gateway-harness.js';
import {
  agent,
  code,
  crashing,
  createFilesHarness,
  type OutputFile,
  owner,
  task,
  text,
  value,
} from './swarm-harness.js';

type Harness = Awaited<ReturnType<typeof createFilesHarness>>;

const PATCH: OutputFile = { kind: 'patch', mediaType: 'text/x-diff', content: text('+ MARKER-patch\n') };
const REPORT: OutputFile = { kind: 'report', mediaType: 'text/markdown', content: text('# MARKER-report\n') };
const LOG: OutputFile = { kind: 'log', mediaType: 'text/plain', content: text('MARKER-log\n') };
const TESTS: OutputFile = { kind: 'test_report', mediaType: 'application/json', content: text('{"MARKER-tests":1}') };
const HANGS = [{ do: 'hang' } as const];
const PRIVATE = { privacy: 'private', goal: 'MARKER-goal', instructions: 'MARKER-instructions' };
const HOUR = 3_600_000;
const self = { owner: 'user-1', clientId: 'agent-client', grantId: 'grant-1' };
/** Shaped like a token without one ever being in the source. */
const tokenLike = () => ['ghp', 'A1b2C3d4'.repeat(5).slice(0, 36)].join('_');

/** Look at the run until its files are dealt with, as an agent that polls does. */
async function collected(h: Harness, runId: string, principal = agent()) {
  for (let looks = 0; looks < 20; looks += 1) {
    await h.later();
    const result = await h.service.result(principal, runId);
    if (!result.ok || result.value.content.state === 'collecting') continue;
    // The runtime names files of one moment in any order.
    const files = result.value.files.toSorted((a, b) => a.name.localeCompare(b.name));
    return { ...result.value, files };
  }
  throw new Error('The files were never stored');
}
const find = (h: Harness, id: string | null, who = self) => findArtifactForPrincipal(h.db, who, id ?? '', h.clock.now);
async function read(h: Harness, id: string | null, who = self): Promise<string | null> {
  const record = await find(h, id, who);
  const bytes = record && (await h.artifacts.readBytes(record));
  return bytes ? new TextDecoder().decode(bytes) : null;
}

describe('Files a Swarm run hands over', () => {
  it('stores patch, report, tests and log with their provenance, for the client and owner of the run', async () => {
    const h = await createFilesHarness([PATCH, REPORT, TESTS, LOG]);
    const runId = await h.started();
    const { files, content } = await collected(h, runId);
    expect(content).toMatchObject({ state: 'available', availableUntil: expect.any(Number) });
    expect(files.map(({ name, mediaType, version, state }) => [name, mediaType, version, state])).toEqual([
      ['main-log-1.log', 'text/plain', 1, 'ready'],
      ['main-patch-1.patch', 'text/plain', 1, 'ready'],
      ['main-report-1.md', 'text/markdown', 1, 'ready'],
      ['main-test-report-1.json', 'application/json', 1, 'ready'],
    ]);
    const [log, patch] = files;
    if (!patch || !log) throw new Error('Missing files');
    expect(patch).toMatchObject({ assignmentId: 'main', direction: 'output', bytes: PATCH.content.byteLength });
    expect(await read(h, patch.artifactId)).toBe('+ MARKER-patch\n');
    expect(await find(h, patch.artifactId, { ...self, owner: 'user-2' })).toBeNull();
    expect(await find(h, patch.artifactId, { ...self, clientId: 'client-2' })).toBeNull();
    expect((patch.expiresAt ?? 0) - (log.expiresAt ?? 0)).toBe(DEFAULT_RETENTION.filesMs - DEFAULT_RETENTION.logsMs);
    // An authenticated link that expires, for a client that cannot take the file inline.
    const record = await find(h, patch.artifactId);
    if (!record) throw new Error('Missing record');
    const link = await h.artifacts.downloadTarget(record);
    expect(link.url).toMatch(/^https:\/\/gateway\.test\//);
    expect(link.url).not.toContain('MARKER');
  });

  it('keeps the files of a run that ended only partly', async () => {
    const h = await createFilesHarness([PATCH], [{ do: 'fail', code: 'internal', message: 'Broken' }]);
    const runId = await h.started();
    const result = await collected(h, runId);
    expect(result.state).not.toBe('completed');
    expect(result.files[0]).toMatchObject({ kind: 'patch', state: 'ready' });
  });

  it('refuses a file with a credential by name, quarantines HTML and never says the value', async () => {
    const secret = tokenLike();
    const h = await createFilesHarness([
      { kind: 'log', mediaType: 'text/plain', content: text(`token ${secret}\n`) },
      { kind: 'file', mediaType: 'application/octet-stream', content: text('<!doctype html><script>1</script>') },
    ]);
    const { files } = await collected(h, await h.started());
    expect(files[1]).toMatchObject({ name: 'main-log-1.log', state: 'refused', reason: 'holds_secret' });
    expect(files[0]?.state).toBe('quarantined');
    expect(await read(h, files[0]?.artifactId ?? '')).toBeNull();
    expect(await h.everything()).not.toContain(secret);
  });

  it.each(['refusal', 'legacy bytes'])('settles an unsafe patch after one runtime read (%s)', async (mode) => {
    const token = ['npm', 's'.repeat(36)].join('_');
    const h = await createFilesHarness([{ ...PATCH, content: text(`+${token}\n`) }]);
    const reads = vi.spyOn(h.files, 'readFile');
    if (mode === 'refusal') {
      reads.mockResolvedValue({
        ok: false,
        error: swarmError('checkpoint_invalid', 'The patch may contain credentials'),
      });
    }
    const runId = await h.started();
    for (let visit = 0; visit < 2; visit++) {
      const { files } = await collected(h, runId);
      expect(files[0]).toMatchObject({ state: 'refused', reason: 'holds_secret', artifactId: null });
    }
    expect(reads).toHaveBeenCalledOnce();
    expect(h.objects.size).toBe(0);
    expect((await h.everything()).includes(token)).toBe(false);
  });

  it('stores no more files of a run than its limit and says which were left out', async () => {
    const many = Array.from(
      { length: SWARM_LIMITS.filesPerRun + 2 },
      (_, n): OutputFile => ({ kind: 'log', mediaType: 'text/plain', content: text(`line ${n}\n`) }),
    );
    const h = await createFilesHarness(many);
    const runId = await h.started();
    await h.later(60_000);
    await h.maintain();
    const { files } = value(await h.service.result(agent(), runId));
    expect(files.filter((file) => file.state === 'ready')).toHaveLength(SWARM_LIMITS.filesPerRun);
    expect(files.filter((file) => file.reason === 'too_many')).toHaveLength(2);
    expect(h.objects.size).toBe(SWARM_LIMITS.filesPerRun);
  });

  it('says that a file is lost instead of retrying after the runtime dropped it', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    await h.store.deleteRun(runId);
    expect((await collected(h, runId)).files[0]).toMatchObject({ state: 'lost', reason: 'not_found' });
  });

  it('never reports a file as ready before its bytes are stored, and tries again', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    h.storage.fails = 'put';
    await h.later();
    const early = value(await h.service.result(agent(), runId));
    expect(early.files[0]?.state).toBe('pending');
    expect(early.content.state).toBe('collecting');
    h.storage.fails = null;
    await h.later(HOUR);
    await h.maintain();
    expect((await collected(h, runId)).files[0]?.state).toBe('ready');
    expect(h.objects.size).toBe(1);
  });

  it.each([false, true])(
    'stores every file exactly once whatever statement a crash hits (statement applied: %s)',
    async (applied) => {
      let steps = 0;
      for (let at = 1; ; at += 1) {
        const h = await createFilesHarness([PATCH, REPORT]);
        const runId = await h.started();
        await h.later();
        const broken = crashing(h.db);
        await ensureSchema(broken.db);
        Object.assign(broken.state, { left: at, applied });
        const dying = h.serviceOver(broken.db);
        for (let looks = 0; looks < 4; looks += 1) {
          await dying.result(agent(), runId).catch(() => undefined);
          h.clock.now += 3_000;
        }
        if (!broken.state.crashed) break;
        steps = at;
        await h.later(10 * 60_000);
        await h.maintain();
        await h.maintain();
        const { files } = value(await h.service.result(agent(), runId));
        expect(
          files.map((file) => file.state),
          `statement ${at}`,
        ).toEqual(['ready', 'ready']);
        for (const file of files) expect(await read(h, file.artifactId), `statement ${at}`).not.toBeNull();
        expect(h.objects.size, `objects at ${at}`).toBe(2);
        expect(await h.rows('SELECT id FROM artifacts'), `rows at ${at}`).toHaveLength(2);
      }
      expect(steps).toBeGreaterThan(20);
    },
    60_000,
  );

  it('leaves the files to the owner alone once the client is revoked, before or after they arrive', async () => {
    for (const when of ['before', 'after']) {
      const h = await createFilesHarness([PATCH]);
      const runId = await h.started();
      if (when === 'after') await collected(h, runId);
      else await h.later();
      value(await h.service.revokeClient(owner(), 'agent-client'));
      const { files } = await collected(h, runId, owner());
      const id = files[0]?.artifactId ?? '';
      expect(files[0]?.state, when).toBe('ready');
      expect(await find(h, id), when).toBeNull();
      // The console finds files by their owner, whichever client they belong to.
      const record = await findOwnedArtifact(h.db, 'user-1', id, h.clock.now);
      expect(record && (await h.artifacts.readBytes(record)), when).toEqual(PATCH.content);
    }
  });
});

describe('A file the person opens on the console', () => {
  it('hands the owner the bytes and name of an attached and a delivered file, and audits it', async () => {
    const h = await createFilesHarness([PATCH]);
    const notes = await h.uploaded('notes.txt', text('MARKER-notes'));
    const runId = await h.started(task('key-1', { files: [notes] }));
    const { files } = await collected(h, runId, owner());
    const read = async (id: string | null) => value(await h.service.file(owner(), runId, id ?? ''));
    const [first, second] = files;
    expect(await read(first?.artifactId ?? null)).toEqual({ name: 'main-patch-1.patch', bytes: PATCH.content });
    expect(await read(second?.artifactId ?? null)).toEqual({ name: 'notes.txt', bytes: text('MARKER-notes') });
    expect(await h.rows(`SELECT id FROM audit_events WHERE action = 'swarm.run.file'`)).toHaveLength(2);
  });

  it('tells only the person whether a run is private', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started(task('key-1', { privacy: 'private' }));
    expect(value(await h.service.status(owner(), runId))).toMatchObject({ privacy: 'private' });
    expect(value(await h.service.list(owner(), { limit: 10, offset: 0 })).runs[0]).toMatchObject({
      privacy: 'private',
    });
    expect(value(await h.service.status(agent(), runId))).not.toHaveProperty('privacy');
  });

  it('refuses agents, other people, files of other runs and files that are not ready', async () => {
    const h = await createFilesHarness([
      PATCH,
      { kind: 'file', mediaType: 'application/octet-stream', content: text('<!doctype html><script>1</script>') },
    ]);
    const other = await h.uploaded('other.txt', text('not part of the run'));
    const runId = await h.started();
    const { files } = await collected(h, runId, owner());
    const ready = files.find((file) => file.state === 'ready')?.artifactId ?? '';
    const [held] = await h.rows<{ id: string }>(
      `SELECT artifact_id AS id FROM swarm_files WHERE state = 'quarantined' AND run_id = ?`,
      runId,
    );
    expect(code(await h.service.file(agent(), runId, ready))).toBe('insufficient_scope');
    expect(code(await h.service.file(owner({ clientId: 'agent-client' }), runId, ready))).toBe('separation_of_duties');
    expect(code(await h.service.file(owner({ subject: 'user-2' }), runId, ready))).toBe('not_found');
    for (const id of [other, held?.id ?? '', '']) {
      expect(code(await h.service.file(owner(), runId, id)), id).toBe('not_found');
    }
    expect(code(await h.service.file(owner(), runId, ready))).toBe('ok');
  });

  it('says that a file was deleted, on request or because its time is over', async () => {
    for (const ends of ['purge', 'time'] as const) {
      const h = await createFilesHarness([PATCH]);
      const runId = await h.started();
      const { files } = await collected(h, runId, owner());
      if (ends === 'purge') value(await h.service.control(owner(), runId, { action: 'purge' }));
      else h.clock.now += DEFAULT_RETENTION.filesMs;
      expect(code(await h.service.file(owner(), runId, files[0]?.artifactId ?? '')), ends).toBe('content_deleted');
    }
  });

  it('asks to try again while storage does not answer', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    const { files } = await collected(h, runId, owner());
    const id = files[0]?.artifactId ?? '';
    const broken = vi.spyOn(h.objects, 'get').mockImplementation(() => {
      throw new Error('Storage is down');
    });
    const answer = await h.service.file(owner(), runId, id);
    broken.mockRestore();
    expect(answer).toMatchObject({ ok: false, error: { code: 'runtime_unavailable', retryable: true } });
    expect(code(await h.service.file(owner(), runId, id))).toBe('ok');
  });
});

describe('Files of a run in unusual states', () => {
  it('names a run without its texts to a revoked client, on status, list and a repeated start', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started(task('key-1', { goal: 'MARKER-goal', instructions: 'MARKER-instructions' }));
    await collected(h, runId);
    await h.rows(
      `UPDATE swarm_runs SET snapshot = json_set(snapshot, '$.assignments[0].title', 'MARKER-title') WHERE id = ?`,
      runId,
    );
    const input = task('key-1', { goal: 'MARKER-goal', instructions: 'MARKER-instructions' });
    const views = async (principal = agent()) => ({
      status: value(await h.service.status(principal, runId)),
      list: value(await h.service.list(principal, { limit: 10, offset: 0 })).runs[0],
    });
    const before = await views();
    expect(JSON.stringify(before.status)).toContain('MARKER-title');
    value(await h.service.revokeClient(owner(), 'agent-client'));

    const again = value(await h.service.start(agent(), input, 'mcp'));
    if (again.status !== 'started') throw new Error('Expected the run');
    for (const [name, run] of Object.entries({ ...(await views()), start: again.run })) {
      expect(JSON.stringify(run), name).not.toContain('MARKER');
      expect(run, name).toMatchObject({ runId, state: before.status.state, finished: true, assignments: [] });
      expect(run?.spend, name).toEqual(before.status.spend);
    }
    for (const [name, run] of Object.entries(await views(owner()))) {
      expect(JSON.stringify(run), name).toContain('MARKER-goal');
      expect(run?.content.state, name).toBe('available');
    }
  });

  it('ends the access of a revoked client to results, events and controls, and leaves them to the owner', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    await collected(h, runId);
    value(await h.service.revokeClient(owner(), 'agent-client'));
    expect(code(await h.service.result(agent(), runId))).toBe('access_revoked');
    expect(code(await h.service.events(agent(), runId, { after: 0, limit: 10 }))).toBe('access_revoked');
    for (const action of ['purge', 'cancel', 'pause', 'resume'] as const) {
      expect(code(await h.service.control(agent(), runId, { action })), action).toBe('access_revoked');
    }
    expect(h.objects.size).toBe(1);
    // It still learns what became of the run and what it cost.
    expect(value(await h.service.status(agent(), runId))).toMatchObject({ finished: true });
    const denied = await h.rows(`SELECT id FROM audit_events WHERE action = 'swarm.run.purge' AND outcome = 'denied'`);
    expect(denied).toHaveLength(1);

    expect(value(await h.service.result(owner(), runId)).files[0]?.state).toBe('ready');
    expect(value(await h.service.events(owner(), runId, { after: 0, limit: 10 })).events.length).toBeGreaterThan(0);
    value(await h.service.control(owner(), runId, { action: 'purge' }));
    expect(h.objects.size).toBe(0);
  });

  it('checks the largest file without a break in it, and the files after it', async () => {
    const h = await createFilesHarness([
      { kind: 'file', mediaType: 'text/plain', content: new Uint8Array(CONTRACT_LIMITS.outputBytes).fill(97) },
      PATCH,
    ]);
    const { files, content } = await collected(h, await h.started());
    expect(content.state).toBe('available');
    expect(files.map((file) => [file.bytes, file.state])).toEqual([
      [CONTRACT_LIMITS.outputBytes, 'ready'],
      [PATCH.content.byteLength, 'ready'],
    ]);
  });

  it('refuses a file whose check fails, says so and goes on with the others', async () => {
    const h = await createFilesHarness([REPORT, PATCH]);
    const runId = await h.started();
    const upload = await h.uploaded('notes.txt', REPORT.content);
    const { decode } = TextDecoder.prototype;
    const broken = vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation(function (
      this: TextDecoder,
      ...args: Parameters<typeof decode>
    ) {
      const decoded = decode.apply(this, args);
      if (decoded.includes('MARKER-report')) throw new RangeError('Maximum call stack size exceeded');
      return decoded;
    });
    try {
      const { files } = await collected(h, runId);
      expect(files.map(({ kind, state, reason }) => [kind, state, reason])).toEqual([
        ['patch', 'ready', null],
        ['report', 'refused', 'scan_failed'],
      ]);
      expect(h.objects.size).toBe(2);
      const refused = await h.service.start(agent(), task('key-2', { files: [upload] }), 'mcp');
      expect(code(refused)).toBe('file_not_usable');
    } finally {
      broken.mockRestore();
    }
  });

  it('says that a file is deleted once the caller deleted it or it expired', async () => {
    const h = await createFilesHarness([PATCH, REPORT]);
    const runId = await h.started();
    const [patch] = (await collected(h, runId)).files;
    const record = await find(h, patch?.artifactId ?? null);
    if (!record) throw new Error('Missing record');
    await h.artifacts.delete(agent(), record);
    const states = async () => (await collected(h, runId)).files.map((file) => [file.kind, file.state]);
    expect(await states()).toEqual([
      ['patch', 'deleted'],
      ['report', 'ready'],
    ]);
    expect((await collected(h, runId)).files[0]).toMatchObject({ artifactId: null, expiresAt: null, reason: null });
    // Also once the scheduled cleanup of artifacts went by.
    await h.artifacts.collect(100);
    expect(await states()).toEqual([
      ['patch', 'deleted'],
      ['report', 'ready'],
    ]);
    await h.db.prepare('UPDATE artifacts SET expires_at = ?').bind(h.clock.now).run();
    expect(await states()).toEqual([
      ['patch', 'deleted'],
      ['report', 'deleted'],
    ]);
  });

  it('gives no id for a file that is still stored and lets no caller settle it', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    h.storage.fails = 'put';
    await h.later();
    expect(value(await h.service.result(agent(), runId)).files[0]).toMatchObject({
      state: 'pending',
      artifactId: null,
    });
    const [row] = await h.rows<{ id: string }>(`SELECT id FROM artifacts WHERE origin = 'swarm'`);
    const record = await find(h, row?.id ?? null);
    if (!record) throw new Error('Missing record');
    await expect(h.artifacts.finalize(agent(), record)).rejects.toMatchObject({ code: 'artifact_not_uploaded' });
    h.storage.fails = null;
    await h.later(HOUR);
    await h.maintain();
    const [file] = (await collected(h, runId)).files;
    expect(file?.state).toBe('ready');
    expect(await read(h, file?.artifactId ?? null)).toBe('+ MARKER-patch\n');
    // Repeating it on a stored file still answers with the file.
    const stored = await find(h, file?.artifactId ?? null);
    expect(stored && (await h.artifacts.finalize(agent(), stored)).artifact.status).toBe('ready');
  });
});

describe('Files handed to a Swarm run', () => {
  it('gives the agent the attached files before it starts', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const input = task('key-1', { files: [id] });
    const quote = value(await h.service.preview(agent(), input));
    expect(quote.terms.files).toMatchObject([{ id, name: 'data.csv', bytes: 4 }]);
    const runId = await h.started(input);
    expect(h.link.state.submitted[0]?.inputs).toMatchObject([{ name: 'data.csv', mediaType: 'text/csv' }]);
    expect([...(h.files.inputs.get(runId)?.files.values() ?? [])]).toEqual([text('a,b\n')]);
    const result = await collected(h, runId);
    expect(result.files).toMatchObject([{ direction: 'input', artifactId: id, state: 'ready' }]);
    // The upload is the caller's: deleting the content of the run does not touch it.
    value(await h.service.control(agent(), runId, { action: 'purge' }));
    expect(await read(h, id)).toBe('a,b\n');
  });

  it.each(['standard', 'private'] as const)('says until when an attached file stays (%s run)', async (privacy) => {
    const h = await createFilesHarness([PATCH]);
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const uploadEnds = (await find(h, id))?.expiresAt ?? 0;
    const runId = await h.started(task('key-1', { privacy, files: [id] }));
    const { content, files } = await collected(h, runId);
    const until = content.availableUntil ?? 0;
    const attached = files.find((file) => file.direction === 'input');
    // The upload of a standard run ends by itself, long before the run's content; a private run takes it along.
    expect(attached?.expiresAt).toBe(privacy === 'private' ? until : uploadEnds);
    expect(uploadEnds < until).toBe(privacy === 'standard');
    expect(files.find((file) => file.direction === 'output')?.expiresAt).toBe(until);
    if (privacy === 'private') return;
    h.clock.now = uploadEnds;
    const after = value(await h.service.result(agent(), runId)).files.find((file) => file.direction === 'input');
    expect(after).toMatchObject({ state: 'deleted', artifactId: null, expiresAt: null });
  });

  it('refuses files of somebody else, unknown, expired or with a credential', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const secret = tokenLike();
    const leaky = await h.uploaded('notes.txt', text(`key ${secret}`));
    const start = (who: ReturnType<typeof agent>, file: string) =>
      h.service.start(who, task(`key-${file}`, { files: [file] }), 'mcp');
    expect(code(await start(agent({ subject: 'user-2' }), id))).toBe('file_not_usable');
    expect(code(await start(agent({ clientId: 'client-2' }), id))).toBe('file_not_usable');
    expect(code(await start(agent(), 'x'.repeat(43)))).toBe('file_not_usable');
    const refused = await start(agent(), leaky);
    expect(code(refused)).toBe('file_holds_secret');
    expect(JSON.stringify(refused)).toContain('notes.txt');
    expect(JSON.stringify(refused)).not.toContain(secret);
    // The preview says so already, before anybody is asked to approve the run.
    expect(await h.service.preview(agent(), task('key-1', { files: [leaky] }))).toEqual(refused);
    h.clock.now += 8 * 24 * HOUR;
    expect(code(await start(agent(), id))).toBe('file_not_usable');
    expect(await h.rows('SELECT id FROM swarm_approvals')).toEqual([]);
  });

  it('checks a file again when the run starts and spends nothing without it', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const input = task('key-1', { files: [id] });
    await h.asking();
    const asked = value(await h.service.start(agent(), input, 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
    value(await h.service.decideApproval(owner(), asked.approval.approvalId, 'approved'));
    await h.artifacts.erase('user-1', id);
    const answer = value(await h.service.start(agent(), input, 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a run');
    expect(answer.run).toMatchObject({ state: 'failed', finished: true });
    expect(h.link.state.submitted).toHaveLength(0);
    expect(await h.ledger(answer.run.runId)).toMatchObject({ settle: 0, open: 0, unknown: 0 });
  });

  it('does not submit a run stopped during delivery of an input file', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const files = h.link.runtime.files;
    if (!files) throw new Error('Expected a runtime with files');
    const put = files.putInput;
    files.putInput = async (...args) => {
      const answer = await put(...args);
      expect(value(await h.service.stopAll(owner())).runs).toBe(1);
      return answer;
    };
    const runId = await h.started(task('key-1', { files: [id] }));
    expect(h.files.inputs.has(runId)).toBe(true);
    expect(h.link.state.submitted).toHaveLength(0);
    await h.later(60_000);
    await h.maintain();
    expect(h.link.state.submitted).toHaveLength(0);
    expect(h.fake.executor.sent).toHaveLength(0);
  });

  it('starts once after the hand-over was interrupted', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    h.link.state.down = 'after';
    const runId = await h.started(task('key-1', { files: [id] }));
    expect(h.link.state.submitted).toHaveLength(0);
    h.link.state.down = null;
    await h.later(60_000);
    await h.maintain();
    await h.later();
    expect(value(await h.service.status(agent(), runId)).state).toBe('completed');
    expect(h.fake.executor.sent).toHaveLength(1);
  });

  it('says so when this gateway moves no files', async () => {
    const h = await createFilesHarness();
    Object.defineProperty(h.link.runtime, 'files', { value: undefined });
    expect(code(await h.service.preview(agent(), task('key-1', { files: ['x'.repeat(43)] })))).toBe(
      'files_unavailable',
    );
  });
});

describe('Retention and privacy', () => {
  it('shows before any spending who sees the content, how long it stays and what nobody can check', async () => {
    const h = await createFilesHarness();
    const { dataHandling, terms } = value(await h.service.preview(agent(), task('key-1', PRIVATE)));
    expect(terms.retention).toMatchObject({ contentMs: HOUR, runtimeMs: 24 * HOUR });
    expect(dataHandling.sharedWith.map(({ name }) => name)).toContain('DeepSeek');
    expect(dataHandling.notes[0]).toMatch(/^The AI model is DeepSeek Flash from DeepSeek\. No other model/);
    expect(dataHandling.notes.join(' ')).toMatch(/cannot check copies/);
    expect(dataHandling.notes.join(' ')).not.toMatch(/zero|guarantee/i);
    await h.asking();
    const asked = value(await h.service.start(agent(), task('key-1', PRIVATE), 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
    expect(asked.approval.dataHandling).toEqual(dataHandling);
  });

  it('explains recovery limits before a private coding run', async () => {
    const h = await createFilesHarness();
    const work = { profile: 'coding', repository: exampleAssignment('main').target };
    const preview = async (privacy: string) =>
      value(await h.service.preview(agent(), task('code', { ...work, privacy }))).dataHandling.notes.join(' ');
    expect(await preview('private')).toContain('No workspace snapshots are taken. Recovery uses the last saved patch.');
    expect(await preview('standard')).not.toContain('No workspace snapshots');
  });

  it('keeps what was approved when the operator changes the setting later', async () => {
    const h = await createFilesHarness([PATCH], undefined, { retention: { ...DEFAULT_RETENTION, filesMs: 48 * HOUR } });
    const runId = await h.started();
    const { availableUntil } = (await collected(h, runId)).content;
    expect((availableUntil ?? 0) - h.clock.now).toBeLessThanOrEqual(48 * HOUR);
    expect((availableUntil ?? 0) - h.clock.now).toBeGreaterThan(47 * HOUR);
  });

  it('deletes logs before the rest, then everything, and keeps state and cost', async () => {
    const h = await createFilesHarness([PATCH, LOG]);
    const runId = await h.started(task('key-1', { goal: 'MARKER-goal' }));
    const { files } = await collected(h, runId);
    h.clock.now += DEFAULT_RETENTION.logsMs + HOUR;
    await h.maintain();
    expect(h.objects.size).toBe(1);
    expect(await read(h, files[1]?.artifactId ?? '')).toBe('+ MARKER-patch\n');
    h.clock.now += DEFAULT_RETENTION.filesMs;
    await h.maintain();
    expect(h.objects.size).toBe(0);
    expect(await h.everything()).not.toContain('MARKER');
    const run = value(await h.service.status(agent(), runId));
    expect(run).toMatchObject({ state: 'completed', content: { state: 'deleted' }, spend: { chargedMicros: 30_000 } });
    expect(code(await h.service.events(agent(), runId, { after: 0, limit: 10 }))).toBe('content_deleted');
  });

  it('lets a private run be taken out in time, then leaves no content anywhere', async () => {
    const h = await createFilesHarness([PATCH, REPORT, LOG]);
    const upload = await h.uploaded('MARKER-name.csv', text('MARKER-input\n'), 'text/csv');
    const runId = await h.started(task('key-1', { ...PRIVATE, files: [upload] }));
    const { files, content } = await collected(h, runId);
    for (const file of files) expect(await read(h, file.artifactId)).toMatch(/MARKER/);
    // The runtime clears its side as soon as the files are safe here, and says so.
    await h.maintain();
    const during = value(await h.service.status(agent(), runId));
    expect(during.content.runtimeDeletion).toMatchObject({ confirmed: true, areas: { files: { state: 'deleted' } } });
    expect(h.files.inputs.size).toBe(0);

    h.clock.now = (content.availableUntil ?? 0) + 1;
    await h.maintain();
    expect(await h.everything()).not.toContain('MARKER');
    expect(h.objects.size).toBe(0);
    expect(value(await h.service.status(agent(), runId))).toMatchObject({
      content: { state: 'deleted' },
      spend: { chargedMicros: 30_000 },
    });
    // Repeating the start finds the finished run and never works again.
    const again = value(await h.service.start(agent(), task('key-1', { ...PRIVATE, files: [upload] }), 'mcp'));
    expect(again).toMatchObject({ status: 'started', replayed: true, run: { runId } });
    expect(h.link.state.submitted).toHaveLength(1);
  });

  it('deletes a private run at once when it is cancelled', async () => {
    const h = await createFilesHarness([PATCH], HANGS);
    const runId = await h.started(task('key-1', PRIVATE));
    await h.later();
    value(await h.service.control(agent(), runId, { action: 'cancel' }));
    for (let looks = 0; looks < 5; looks += 1) {
      await h.later(60_000);
      await h.maintain();
    }
    expect(value(await h.service.status(agent(), runId))).toMatchObject({
      state: 'cancelled',
      content: { state: 'deleted', runtimeDeletion: { confirmed: true } },
    });
    expect(await h.everything()).not.toContain('MARKER');
  });

  it('deletes a private run that nobody ever looks at, also when the runtime never answers again', async () => {
    const h = await createFilesHarness([PATCH], HANGS);
    const runId = await h.started(task('key-1', PRIVATE));
    await h.later();
    h.link.state.down = 'before';
    for (let hours = 0; hours < 60; hours += 1) {
      h.clock.now += HOUR;
      await h.maintain();
    }
    expect(await h.everything()).not.toContain('MARKER');
    const run = value(await h.service.status(agent(), runId));
    expect(run.content).toMatchObject({ state: 'deleted', runtimeDeletion: null });
  });

  it.each([HOUR, 24 * HOUR])(
    'deletes a private run on time while the runtime never recovers (window: %s ms)',
    async (exportMs) => {
      const h = await createFilesHarness([PATCH, REPORT], undefined, { retention: { ...DEFAULT_RETENTION, exportMs } });
      const upload = await h.uploaded('MARKER-name.csv', text('MARKER-input\n'), 'text/csv');
      const runId = await h.started(task('key-1', { ...PRIVATE, files: [upload] }));
      await h.later();
      const { readFile, purge } = h.files;
      const down = async () => ({ ok: false as const, error: swarmError('runtime_unavailable', 'No answer') });
      Object.assign(h.files, { readFile: down, purge: down });
      value(await h.service.status(agent(), runId));
      const until = value(await h.service.status(agent(), runId)).content.availableUntil ?? 0;
      expect(until).toBeGreaterThan(0);
      while (h.clock.now + 60_000 < until) {
        h.clock.now += 60_000;
        await h.maintain();
      }
      expect(value(await h.service.status(agent(), runId)).goal).toBe('MARKER-goal');
      h.clock.now = until;
      for (let passes = 0; passes < 3; passes += 1) await h.maintain();
      expect(await h.everything()).not.toContain('MARKER');
      expect(h.objects.size).toBe(0);
      expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
      Object.assign(h.files, { readFile, purge });
    },
  );

  it('keeps what the runtime last confirmed, also when it stops asking', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    const { content } = await collected(h, runId);
    const says = (workspace: 'failed' | 'absent', files: 'deleted' | 'absent') => async () => {
      const area = (state: 'failed' | 'deleted' | 'absent') => ({ state, until: null });
      const areas = {
        workspace: area(workspace),
        snapshots: area('absent'),
        files: area(files),
        history: area('failed'),
      };
      return { ok: true as const, evidence: { at: h.clock.now, areas } };
    };
    const reported = async () => value(await h.service.status(agent(), runId)).content.runtimeDeletion;
    const wait = async () => {
      h.clock.now += HOUR;
      await h.maintain();
    };
    expect(content.state).toBe('available');
    Object.assign(h.files, { purge: says('failed', 'deleted') });
    value(await h.service.control(agent(), runId, { action: 'purge' }));
    await wait();
    expect(await reported()).toMatchObject({ confirmed: false, areas: { files: { state: 'deleted' } } });
    // A runtime that has forgotten the run knows less than it said before.
    Object.assign(h.files, { purge: says('absent', 'absent') });
    await wait();
    const last = await reported();
    expect(last).toMatchObject({
      confirmed: false,
      areas: { workspace: { state: 'absent' }, files: { state: 'deleted' }, history: { state: 'failed' } },
    });
    let asked = 0;
    Object.assign(h.files, {
      purge: async () => {
        asked += 1;
        return { ok: false as const, error: swarmError('not_found', 'No such run') };
      },
    });
    h.clock.now += 48 * HOUR;
    await wait();
    expect(asked).toBe(0);
    expect(await reported()).toEqual(last);
  });

  it('serves nothing of a private run past its window, even before the cleanup had its turn', async () => {
    const h = await createFilesHarness([PATCH]);
    const upload = await h.uploaded('MARKER-name.csv', text('MARKER-input\n'), 'text/csv');
    const input = task('key-1', { ...PRIVATE, files: [upload] });
    const runId = await h.started(input);
    const { content, files } = await collected(h, runId);
    const patch = files.find((file) => file.kind === 'patch');
    h.clock.now = (content.availableUntil ?? 0) - 1;
    expect(value(await h.service.list(agent(), { limit: 10, offset: 0 })).runs[0]?.goal).toBe('MARKER-goal');
    h.clock.now += 1;
    // Another caller holds the run, so this one cannot delete it either.
    await h.db
      .prepare('UPDATE swarm_runs SET content_next_at = ?')
      .bind(h.clock.now + HOUR)
      .run();
    const answers = [
      value(await h.service.list(agent(), { limit: 10, offset: 0 })),
      value(await h.service.list(owner(), { limit: 10, offset: 0 })),
      value(await h.service.status(agent(), runId)),
      value(await h.service.result(agent(), runId)),
      value(await h.service.start(agent(), input, 'mcp')),
    ];
    for (const answer of answers) expect(JSON.stringify(answer)).not.toContain('MARKER');
    expect(value(await h.service.result(agent(), runId))).toMatchObject({
      assignments: [],
      content: { state: 'deleting' },
      files: [{ state: 'deleted' }, { state: 'deleted' }],
    });
    expect(code(await h.service.events(agent(), runId, { after: 0, limit: 10 }))).toBe('content_deleted');
    for (const id of [upload, patch?.artifactId ?? null]) expect(await find(h, id)).toBeNull();
    // Asking for the deletion still works, and really deletes.
    value(await h.service.control(agent(), runId, { action: 'purge' }));
    await h.later(HOUR);
    await h.maintain();
    expect(await h.everything()).not.toContain('MARKER');
  });

  it('keeps records as long as the approval said, whatever the operator sets later', async () => {
    const DAY = 24 * HOUR;
    for (const [approved, later] of [
      [30, 1],
      [1, 90],
    ] as const) {
      const retention = (days: number) => ({ ...DEFAULT_RETENTION, recordsMs: days * DAY });
      const h = await createFilesHarness([PATCH], undefined, { retention: retention(approved) });
      const runId = await h.started();
      value(await h.service.status(agent(), runId));
      await collected(h, runId);
      value(await h.service.control(agent(), runId, { action: 'purge' }));
      const { expiresAt } = value(await h.service.status(agent(), runId));
      const service = h.serviceOver(h.db, { retention: retention(later) });
      const pass = () => service.maintain({ canAfford: () => true, charge: () => undefined } as never);
      h.clock.now = expiresAt + approved * DAY - 1;
      await pass();
      await pass();
      expect(await h.rows('SELECT id FROM swarm_runs'), `${approved} days`).toHaveLength(1);
      h.clock.now += 1;
      await pass();
      expect(await h.rows('SELECT id FROM swarm_runs'), `${approved} days`).toHaveLength(0);
      expect(await h.rows('SELECT ref FROM swarm_files')).toHaveLength(0);
    }
  });

  it('drops an unanswered private request once it has expired', async () => {
    const h = await createFilesHarness();
    await h.asking();
    expect(value(await h.service.start(agent(), task('key-1', PRIVATE), 'mcp')).status).toBe('approval_required');
    h.clock.now += SWARM_LIMITS.approvalTtlMs + 1;
    await h.maintain();
    expect(await h.everything()).not.toContain('MARKER');
  });

  it.each(['delete', 'pretend'] as const)('owes a deletion until the bytes are gone (storage: %s)', async (fails) => {
    const h = await createFilesHarness([PATCH, REPORT]);
    const runId = await h.started(task('key-1', PRIVATE));
    const { files } = await collected(h, runId);
    h.storage.fails = fails;
    const run = value(await h.service.control(agent(), runId, { action: 'purge' }));
    expect(run.content.state).toBe('deleting');
    expect(h.objects.size).toBe(2);
    // Access ends at once, whatever storage does.
    for (const file of files) expect(await find(h, file.artifactId)).toBeNull();
    await h.later(HOUR);
    await h.maintain();
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleting');
    h.storage.fails = null;
    await h.later(7 * HOUR);
    await h.maintain();
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
    expect(h.objects.size).toBe(0);
    expect(await h.everything()).not.toContain('MARKER');
  });

  it('still owes a deletion that storage only pretends, when the cleanup of artifacts comes first', async () => {
    const h = await createFilesHarness([PATCH, REPORT]);
    const upload = await h.uploaded('MARKER-name.csv', text('MARKER-input\n'), 'text/csv');
    const runId = await h.started(task('key-1', { ...PRIVATE, files: [upload] }));
    await collected(h, runId);
    h.storage.fails = 'pretend';
    value(await h.service.control(agent(), runId, { action: 'purge' }));
    const deletions = () => h.rows(`SELECT id FROM audit_events WHERE action = 'swarm.run.content_deleted'`);
    for (let days = 0; days < 3; days += 1) {
      await h.artifacts.collect(100);
      await h.maintain();
      expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleting');
      h.clock.now += 25 * HOUR;
    }
    expect(h.objects.size).toBe(3);
    expect(await deletions()).toHaveLength(0);
    h.storage.fails = null;
    await h.maintain();
    await h.artifacts.collect(100);
    expect(h.objects.size).toBe(0);
    expect(await h.rows('SELECT id FROM artifacts')).toEqual([]);
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
    expect(await deletions()).toHaveLength(1);
  });

  it('confirms that a file the caller deleted before is gone, before it reports the run as deleted', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    const [file] = (await collected(h, runId)).files;
    const record = await find(h, file?.artifactId ?? null);
    if (!record) throw new Error('Missing record');
    h.storage.fails = 'pretend';
    await h.artifacts.delete(agent(), record);
    h.clock.now += 25 * HOUR;
    await h.artifacts.collect(100);
    value(await h.service.control(agent(), runId, { action: 'purge' }));
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleting');
    h.storage.fails = null;
    await h.later(HOUR);
    await h.maintain();
    expect(h.objects.size).toBe(0);
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
  });

  it('cleans up other artifacts first, and leaves uploads of standard runs to the usual cleanup', async () => {
    const h = await createFilesHarness([PATCH]);
    const attached = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const runId = await h.started(task('key-1', { files: [attached] }));
    await collected(h, runId);
    const file = value(await h.service.result(agent(), runId)).files.find((one) => one.direction === 'output');
    const record = await find(h, file?.artifactId ?? null);
    if (!record) throw new Error('Missing record');
    await h.artifacts.delete(agent(), record);
    h.clock.now += 8 * 24 * HOUR;
    expect(await h.artifacts.collect(1)).toEqual({ collected: 1 });
    expect(await h.rows('SELECT id FROM artifacts')).toEqual([{ id: file?.artifactId }]);
    expect(h.objects.size).toBe(0);
  });

  it.each([false, true])(
    'finishes a deletion whatever statement a crash hits (statement applied: %s)',
    async (applied) => {
      let steps = 0;
      for (let at = 1; ; at += 1) {
        const h = await createFilesHarness([PATCH, REPORT]);
        const runId = await h.started(task('key-1', PRIVATE));
        await collected(h, runId);
        h.clock.now += 2 * HOUR;
        const broken = crashing(h.db);
        await ensureSchema(broken.db);
        Object.assign(broken.state, { left: at, applied });
        await h
          .serviceOver(broken.db)
          .maintain({ canAfford: () => true, charge: () => undefined } as never)
          .catch(() => undefined);
        if (!broken.state.crashed) break;
        steps = at;
        h.clock.now += HOUR;
        await h.maintain();
        expect(value(await h.service.status(agent(), runId)).content.state, `statement ${at}`).toBe('deleted');
        expect(h.objects.size, `objects at ${at}`).toBe(0);
        expect(await h.everything(), `content at ${at}`).not.toContain('MARKER');
      }
      expect(steps).toBeGreaterThan(15);
    },
    60_000,
  );

  it('deletes on request right away, long before the retention ends', async () => {
    for (const privacy of ['standard', 'private']) {
      const h = await createFilesHarness([PATCH, REPORT]);
      const runId = await h.started(task('key-1', { privacy }));
      await collected(h, runId);
      await h.maintain();
      value(await h.service.control(agent(), runId, { action: 'purge' }));
      expect(value(await h.service.status(agent(), runId)).content.state, privacy).toBe('deleted');
      expect(h.objects.size, privacy).toBe(0);
    }
  });

  it('deletes on request only what is finished, and only for who may see it', async () => {
    const h = await createFilesHarness([PATCH], HANGS);
    const runId = await h.started();
    const refused = await h.service.control(agent(), runId, { action: 'purge' });
    expect(code(refused)).toBe('not_finished');
    expect(refused).toMatchObject({ error: { remediation: expect.stringContaining('cancelled before') } });
    expect(code(await h.service.control(agent({ subject: 'user-2' }), runId, { action: 'purge' }))).toBe('not_found');
  });

  it.each([1, 3])('keeps every step within its declared cost, attached files included (results: %s)', async (count) => {
    const h = await createFilesHarness([PATCH, REPORT, LOG].slice(0, count));
    const ids: string[] = [];
    for (let n = 0; n < 10; n += 1) ids.push(await h.uploaded(`in-${n}.txt`, text(`MARKER-${n}`)));
    const runId = await h.started(task('key-1', { ...PRIVATE, files: ids }));
    const spent: number[] = [];
    const { db, counter } = countingDatabase(h.db);
    const service = h.serviceOver(db);
    let start = 0;
    const budget = {
      canAfford: () => true,
      charge: (cost: { queries: number }) => {
        // Every statement of a batch counts, as D1 counts them.
        if (spent.length > 0) expect(counter.executed - start).toBeLessThanOrEqual(spent.at(-1) ?? 0);
        start = counter.executed;
        spent.push(cost.queries);
      },
    };
    for (const ms of [60_000, 60_000, 2 * HOUR]) {
      await h.later(ms);
      await service.maintain(budget as never);
    }
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
    expect(spent.filter((queries) => queries === SWARM_CONTENT_COST.queries).length).toBeGreaterThan(11 + count);
    // One run and one step of content fit the smallest budget together.
    expect(SWARM_RUN_COST.queries + SWARM_CONTENT_COST.queries + 2).toBeLessThanOrEqual(43);
  });

  it('keeps every step within its declared cost for the most files a run can hand over', async () => {
    const many = Array.from(
      { length: SWARM_LIMITS.filesPerRun + 2 },
      (_, n): OutputFile => ({ kind: 'log', mediaType: 'text/plain', content: text(`line ${n}\n`) }),
    );
    const h = await createFilesHarness(many);
    await h.started();
    await h.later(60_000);
    // Take in the end of the run without a step of its content.
    await h.maintain({ canAfford: ({ fetches }) => fetches !== SWARM_CONTENT_COST.fetches });
    const { db, counter } = countingDatabase(h.db);
    const service = h.serviceOver(db);
    await ensureSchema(db);
    let start: number | null = null;
    const steps: number[] = [];
    const close = () => {
      if (start !== null) steps.push(counter.executed - start);
      start = null;
    };
    await service.maintain({
      canAfford: () => true,
      charge: (cost: unknown) => {
        close();
        if (cost === SWARM_CONTENT_COST) start = counter.executed;
      },
    } as never);
    close();
    expect(steps.length).toBeGreaterThan(SWARM_LIMITS.filesPerRun);
    expect(Math.max(...steps)).toBeLessThanOrEqual(SWARM_CONTENT_COST.queries);
    expect(await h.rows('SELECT ref FROM swarm_files')).toHaveLength(SWARM_LIMITS.filesPerRun + 2);
  });

  it.each(['before', 'after'] as const)(
    'keeps every step within its declared cost when a file is deleted right %s its bytes land',
    async (when) => {
      for (const privacy of ['standard', 'private']) {
        const h = await createFilesHarness([PATCH]);
        const runId = await h.started(task('key-1', { privacy }));
        await h.later(60_000);
        const { db, counter } = countingDatabase(h.db);
        const service = h.serviceOver(db);
        await ensureSchema(db);
        let deleted = false;
        h.storage.onPut = async (write) => {
          if (when === 'after') await write();
          const [row] = await h.rows<{ id: string }>('SELECT id FROM artifacts');
          const record = await findOwnedArtifact(h.db, 'user-1', row?.id ?? '', h.clock.now);
          if (!record) throw new Error('The file has no row yet');
          await h.artifacts.delete(agent(), record);
          deleted = true;
          if (when === 'before') await write();
        };
        let start: number | null = null;
        const steps: number[] = [];
        const close = () => {
          if (start !== null) steps.push(counter.executed - start);
          start = null;
        };
        const { failed } = await service.maintain({
          canAfford: () => true,
          charge: (cost: unknown) => {
            close();
            if (cost === SWARM_CONTENT_COST) start = counter.executed;
          },
        } as never);
        close();
        expect(deleted).toBe(true);
        expect(failed).toBe(0);
        expect(Math.max(...steps), privacy).toBeLessThanOrEqual(SWARM_CONTENT_COST.queries);
        // The same pass also confirmed the deletion.
        expect(h.objects.size).toBe(0);
        expect(await h.rows('SELECT id FROM artifacts')).toEqual([]);
        expect(await h.rows('SELECT state, name FROM swarm_files')).toEqual([{ state: 'deleted', name: '' }]);
        const { content, files } = value(await h.service.result(agent(), runId));
        expect(content.state).toBe('available');
        expect(files.map((file) => file.state)).toEqual(['deleted']);
      }
    },
  );

  it('takes few statements for a status read that stores files', async () => {
    const h = await createFilesHarness([PATCH, REPORT, LOG]);
    const runId = await h.started();
    await h.later();
    const { db, counter } = countingDatabase(h.db);
    await h.serviceOver(db).result(agent(), runId);
    expect(counter.calls).toBeLessThanOrEqual(45);
  });
});
