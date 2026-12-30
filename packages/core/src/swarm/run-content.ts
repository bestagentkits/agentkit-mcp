import {
  type ArtifactRef,
  CI_FIX_ROUNDS,
  CONTRACT_LIMITS,
  DOCUMENTS,
  type DocumentReader,
  DocumentType,
  documentModel,
  isPurged,
  PURGE_AREAS,
  type PurgeEvidence,
  type RunRequest,
  type SwarmError,
  type SwarmRuntime,
  swarmError,
} from '@agentkit-mcp/swarm';
import { canKeepPatch } from '@agentkit-mcp/swarm/credentials';
import type { ArtifactService } from '../artifacts/artifact-service.js';
import {
  findArtifactsForPrincipal,
  findOwnedArtifact,
  type Guard,
  newArtifactId,
} from '../artifacts/artifact-store.js';
import { type ArtifactMimeType, inspectContent, isArtifactMimeType } from '../artifacts/content-inspection.js';
import { type AuditSink, holdsObviousSecret } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { logFailure } from '../observability/log-line.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import { type JobPrincipal, jobError } from '../tasks/job-store.js';
import { documentTranscript, originalMatches } from './documents.js';
import { fail, notFound, type SwarmResult } from './failure.js';
import { type RetentionSettings, SWARM_LIMITS } from './limits.js';
import type { SkillBundle } from './run-skills.js';
import { bareReason, type ContentState, createSwarmStore, type RunRow, type StoredRun, toRun } from './store.js';
import {
  artifactIdOf,
  MAIN_ID,
  modelInWords,
  retentionOf,
  type SwarmTerms,
  skillLines,
  type TermsFile,
} from './terms.js';

export interface RunContentDeps {
  db: SqlDatabase;
  audit: AuditSink;
  runtime: SwarmRuntime;
  now(): number;
  /** Without it, or without a runtime that moves files, runs work on text alone. */
  artifacts?: ArtifactService | undefined;
  documentReader?: DocumentReader | undefined;
  retention: RetentionSettings;
  /** Holds the files of a client that lost its access, so that only the owner reaches them. */
  ownerClientId: string;
}

/**
 * `pending` until the bytes are stored and checked, `ready` while they can be fetched. `refused` and
 * `lost` were never stored; `quarantined` is stored but not handed out.
 */
export type RunFileState = 'pending' | 'ready' | 'quarantined' | 'refused' | 'lost' | 'deleted';

export interface RunFileView {
  /** For the artifact tools and links, once the file is ready. */
  artifactId: string | null;
  direction: 'input' | 'output';
  /** Who made it. For an attached file, who goes on with the work saved in it, if it is such a file. */
  assignmentId: string | null;
  kind: ArtifactRef['kind'];
  name: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  /** Counts the files of one kind an assignment handed over, oldest first. */
  version: number;
  state: RunFileState;
  /** Why it is not ready. */
  reason: string | null;
  /** When it is gone. An attached file keeps the time of its upload, which a standard run does not change. */
  expiresAt: number | null;
}

export interface RunFileBytes {
  name: string;
  bytes: Uint8Array;
}

export interface ContentView {
  state: 'working' | 'collecting' | 'available' | 'deleting' | 'deleted';
  /** When goal, results and files are deleted here. Null while the run works. */
  availableUntil: number | null;
  /** What the runtime reported about its own copies, once asked to delete them. */
  runtimeDeletion: (PurgeEvidence & { confirmed: boolean }) | null;
}

interface FileRow {
  owner: string;
  run_id: string;
  ref: string;
  direction: 'input' | 'output';
  assignment_id: string | null;
  runtime_id: string;
  kind: ArtifactRef['kind'];
  name: string;
  media_type: string;
  bytes: number;
  sha256: string;
  version: number;
  artifact_id: string;
  state: RunFileState;
  reason: string | null;
  tries: number;
  until: number | null;
}

const isOver = (run: StoredRun) => run.phase === 'reconciling' || run.phase === 'ended';
const isDeleted = (run: StoredRun) => run.contentState === 'purging' || run.contentState === 'purged';

export function contentView(run: StoredRun): ContentView {
  const { runtimePurge } = run;
  return {
    state: !isOver(run)
      ? 'working'
      : ({ open: 'collecting', kept: 'available', purging: 'deleting', purged: 'deleted' } as const)[run.contentState],
    availableUntil: isDeleted(run) ? null : run.contentUntil,
    runtimeDeletion: runtimePurge && { ...runtimePurge, confirmed: isPurged(runtimePurge) },
  };
}

/** A later report that finds nothing in a place does not hide that something was deleted there. */
function withEarlier(evidence: PurgeEvidence, before: PurgeEvidence | null): PurgeEvidence {
  const areas = { ...evidence.areas };
  for (const area of PURGE_AREAS) {
    if (before?.areas[area].state === 'deleted' && areas[area].state === 'absent') areas[area] = before.areas[area];
  }
  return { ...evidence, areas };
}

/** A type the artifact store takes. Diffs and other text are plain text, anything else is bytes. */
function mimeTypeOf(mediaType: string): ArtifactMimeType {
  const bare = mediaType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (isArtifactMimeType(bare)) return bare;
  return bare.startsWith('text/') ? 'text/plain' : 'application/octet-stream';
}
const EXTENSIONS: Partial<Record<ArtifactMimeType, string>> = {
  'application/json': 'json',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'text/csv': 'csv',
  'text/markdown': 'md',
  'text/plain': 'txt',
};
/** The result files of research say in their media type which of the two fixed names they have. */
const RESEARCH_FILES = /;\s*name=(report|sources)\.(md|json)$/;
/** The runtime gives no other names: these say what the file is and never quote the work. */
function nameOf(assignmentId: string, ref: ArtifactRef, version: number): string {
  const extension =
    ref.kind === 'patch' ? 'patch' : ref.kind === 'log' ? 'log' : (EXTENSIONS[mimeTypeOf(ref.mediaType)] ?? 'bin');
  const assignment = assignmentId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 100);
  const result = RESEARCH_FILES.exec(ref.mediaType);
  if (result) {
    const [, stem, ending] = result;
    // The only piece of work of a run needs no prefix.
    const owner = assignment === MAIN_ID ? '' : `${assignment}-`;
    return `${owner}${stem}${version === 1 ? '' : `-${version}`}.${ending}`;
  }
  return `${assignment}-${ref.kind.replace('_', '-')}-${version}.${extension}`;
}

async function sha256Of(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
/** A PDF can be valid UTF-8. Generic binary uploads can carry any of the three document formats. */
function rawDocument(mediaType: string, bytes: Uint8Array): boolean {
  // The longest of their signatures is the eight-byte PNG header.
  const header = bytes.subarray(0, 8);
  return DocumentType.options.some((type) => type === mediaType || inspectContent(header, type).verdict === 'accept');
}

/** Why a file may not pass, if so. One that cannot be checked does not, and never will on another try. */
function scan(bytes: Uint8Array): 'holds_secret' | 'scan_failed' | null {
  try {
    return holdsObviousSecret(new TextDecoder().decode(bytes)) ? 'holds_secret' : null;
  } catch (error) {
    logFailure('gateway.swarm', 'scan_failed', error);
    return 'scan_failed';
  }
}

/** The request without what the run was about; the rest of the gateway still reads its shape. */
const bareRequest = ({ inputs: _, github: __, tools, ...request }: RunRequest): RunRequest => ({
  ...request,
  ...(tools ? { capabilities: request.capabilities.filter((capability) => capability !== 'tools.read') } : {}),
  goal: 'Deleted',
  assignments: request.assignments.map((assignment) => ({
    ...assignment,
    title: 'Deleted',
    instructions: 'Deleted',
    target: null,
    checkpoint: null,
  })),
});

/** A run whose content its viewer may not see any more, shown as if its deletion had already begun. */
const withoutContent = (run: StoredRun): StoredRun => ({
  ...run,
  contentState: 'purging',
  request: bareRequest(run.request),
  reason: bareReason(run.reason),
  snapshot: run.snapshot && { ...run.snapshot, assignments: [], reason: bareReason(run.snapshot.reason) },
});

/** What one step left: the state the run should be in, and when the next step is due. */
interface Step {
  state: ContentState;
  next: number | null;
}

/**
 * The files and the text of a run: attached files on their way in, results on their way out, and the
 * deletion of both. Everything after the run's end happens in small steps that any caller may take,
 * a status read as well as the scheduled pass. One caller at a time holds a run; a step that crashed
 * is repeated once its lease is over, and repeating a step never makes a second copy.
 */
export function createRunContent(deps: RunContentDeps) {
  const { db, runtime, artifacts, now } = deps;
  const canMove = artifacts !== undefined && runtime.files !== undefined;

  async function filesOf(run: StoredRun): Promise<FileRow[]> {
    const { results } = await db
      .prepare('SELECT * FROM swarm_files WHERE run_id = ? AND owner = ? ORDER BY direction, created_at, rowid')
      .bind(run.id, run.owner)
      .all<FileRow>();
    return results;
  }

  /**
   * True while the content of the run is still open and the caller whose lease this is holds it. A
   * step can sleep through its lease, so whatever it stores is stored under this condition: by then
   * another caller may have stored the same file, or deleted it.
   */
  const holds = (run: StoredRun, lease: number): Guard => ({
    sql: `EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ? AND id = ? AND content_state = 'open'
      AND content_next_at = ?)`,
    params: [run.owner, run.id, lease],
  });

  const setFile = (
    row: FileRow,
    held: Guard,
    change: { state: RunFileState; reason?: string | null; until?: number | null },
  ): SqlStatement =>
    db
      .prepare(
        `UPDATE swarm_files SET state = ?, reason = ?, until = ?, updated_at = ?
         WHERE run_id = ? AND ref = ? AND ${held.sql}`,
      )
      .bind(change.state, change.reason ?? null, change.until ?? null, now(), row.run_id, row.ref, ...held.params);

  const retryAt = (run: StoredRun) =>
    now() + Math.min(SWARM_LIMITS.contentRetryMaxMs, SWARM_LIMITS.contentRetryMs * 2 ** Math.min(run.contentTries, 12));

  /** Whether the content of a finished run should be gone, although no step has deleted it yet. */
  const isPastWindow = (run: StoredRun) =>
    isOver(run) && !isDeleted(run) && run.contentUntil !== null && now() >= run.contentUntil;

  /** One row for every file the snapshot names, whatever became of it. */
  async function register(run: StoredRun, known: FileRow[], lease: number): Promise<FileRow[]> {
    const outputs = known.filter((row) => row.direction === 'output');
    const refs = new Set(outputs.map((row) => row.ref));
    let bytes = outputs.reduce((sum, row) => sum + (row.state === 'refused' ? 0 : row.bytes), 0);
    const versions = new Map<string, number>();
    for (const row of outputs) {
      const group = `${row.assignment_id} ${row.kind}`;
      versions.set(group, Math.max(versions.get(group) ?? 0, row.version));
    }
    const added: FileRow[] = [];
    const mostFiles = Math.max(SWARM_LIMITS.filesPerRun, SWARM_LIMITS.filesPerAgent * run.request.assignments.length);
    for (const { id, artifacts: named, checkpoint } of run.snapshot?.assignments ?? []) {
      for (const file of [...named, ...(checkpoint?.patch ? [checkpoint.patch] : [])]) {
        const ref = `${id}/${file.id}`;
        if (refs.has(ref)) continue;
        refs.add(ref);
        const group = `${id} ${file.kind}`;
        const version = (versions.get(group) ?? 0) + 1;
        versions.set(group, version);
        const reason = !canMove
          ? 'files_unavailable'
          : file.bytes > CONTRACT_LIMITS.outputBytes || bytes + file.bytes > SWARM_LIMITS.fileBytesPerRun
            ? 'too_large'
            : outputs.length + added.length >= mostFiles
              ? 'too_many'
              : null;
        if (!reason) bytes += file.bytes;
        added.push({
          owner: run.owner,
          run_id: run.id,
          ref,
          direction: 'output',
          assignment_id: id,
          runtime_id: file.id,
          kind: file.kind,
          name: nameOf(id, file, version),
          media_type: mimeTypeOf(file.mediaType),
          bytes: file.bytes,
          sha256: file.sha256,
          version,
          artifact_id: newArtifactId(),
          state: reason ? 'refused' : 'pending',
          reason,
          tries: 0,
          until: null,
        });
      }
    }
    if (added.length > 0) {
      // One statement however many files there are, so that the first step costs no more than the others.
      await db
        .prepare(
          `INSERT INTO swarm_files (owner, run_id, ref, direction, assignment_id, runtime_id, kind, name, media_type,
             bytes, sha256, version, artifact_id, state, reason, created_at, updated_at)
           SELECT ?1, ?2, json_extract(value, '$.ref'), json_extract(value, '$.direction'),
             json_extract(value, '$.assignment_id'), json_extract(value, '$.runtime_id'), json_extract(value, '$.kind'),
             json_extract(value, '$.name'), json_extract(value, '$.media_type'), json_extract(value, '$.bytes'),
             json_extract(value, '$.sha256'), json_extract(value, '$.version'), json_extract(value, '$.artifact_id'),
             json_extract(value, '$.state'), json_extract(value, '$.reason'), ?3, ?3
           FROM json_each(?4)
           WHERE EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ?1 AND id = ?2 AND content_state = 'open'
             AND content_next_at = ?5)
           ORDER BY key
           ON CONFLICT DO NOTHING`,
        )
        .bind(run.owner, run.id, now(), JSON.stringify(added), lease)
        .run();
    }
    return [...known, ...added];
  }

  /**
   * Fetch one file from the runtime and store it. Throws when it is worth another try. `not_held`: the
   * run was not this caller's any more; `deleted`: somebody deleted the file, and that is not confirmed.
   */
  async function collect(
    run: StoredRun,
    row: FileRow,
    until: number,
    lease: number,
  ): Promise<'settled' | 'not_held' | 'deleted'> {
    const held = holds(run, lease);
    const note = async (change: { state: RunFileState; reason: string }) =>
      (await setFile(row, held, change).run()).meta.changes === 1 ? 'settled' : 'not_held';
    if (!artifacts || !runtime.files || now() >= run.expiresAt) {
      return note({ state: 'lost', reason: 'expired' });
    }
    const read = await runtime.files.readFile({ as: 'owner', owner: run.owner }, run.id, row.runtime_id);
    if (!read.ok) {
      if (read.error.retryable) throw new Error(`The runtime did not hand over a file: ${read.error.code}`);
      // readFile uses checkpoint_invalid for a patch refused by the runtime's credential check.
      if (row.kind === 'patch' && read.error.code === 'checkpoint_invalid') {
        return note({ state: 'refused', reason: 'holds_secret' });
      }
      return note({ state: 'lost', reason: read.error.code });
    }
    const { content } = read;
    if (content.byteLength !== row.bytes || (await sha256Of(content)) !== row.sha256) {
      throw new Error('A file differs from what the runtime announced');
    }
    // An older runtime may still send the bytes. Apply the same patch check during a rolling update.
    if (row.kind === 'patch') {
      if (!canKeepPatch(content)) return note({ state: 'refused', reason: 'holds_secret' });
    } else {
      const finding = scan(content);
      if (finding) return note({ state: 'refused', reason: finding });
    }
    const kept = await artifacts.keepRunFile({
      id: row.artifact_id,
      principal: run.withheld
        ? { owner: run.owner, clientId: deps.ownerClientId, grantId: null }
        : { owner: run.owner, clientId: run.clientId, grantId: run.grantId },
      filename: row.name,
      mimeType: mimeTypeOf(row.media_type),
      sha256: row.sha256,
      bytes: content,
      expiresAt: until,
      quota: SWARM_LIMITS.fileQuota,
      hold: {
        guard: held,
        until: lease,
        watchMs: SWARM_LIMITS.contentWriteWatchMs,
        settled: ({ status, reason }) => [
          setFile(
            row,
            {
              sql: `${held.sql} AND EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND owner = ? AND status = ?)`,
              params: [...held.params, row.artifact_id, run.owner, status],
            },
            { state: status, reason, until },
          ),
          // The client may have lost its access while the file was on its way.
          db
            .prepare(
              `UPDATE artifacts SET client_id = ?, grant_id = NULL WHERE id = ? AND owner = ?
                 AND EXISTS (SELECT 1 FROM swarm_runs WHERE id = ? AND withheld = 1)`,
            )
            .bind(deps.ownerClientId, row.artifact_id, run.owner, run.id),
        ],
      },
    });
    if (kept.status === 'not_held' || kept.status === 'deleted') return kept.status;
    if (kept.status === 'over_quota') return note({ state: 'refused', reason: 'over_quota' });
    if (kept.status === 'refused') return note({ state: 'refused', reason: kept.reason });
    return 'settled';
  }

  /** Store the next file of a finished run, or note that all of them are dealt with. */
  async function store(run: StoredRun, lease: number): Promise<Step> {
    const retention = run.retention ?? retentionOf(run.request.privacy, deps.retention);
    const contentUntil = run.contentUntil ?? now() + retention.contentMs;
    const logsUntil = contentUntil - retention.contentMs + retention.logsMs;
    const rows = await register(run, await filesOf(run), lease);
    const pending = rows.filter((row) => row.state === 'pending').sort((a, b) => a.tries - b.tries);
    const row = pending[0];
    const last = pending.length <= 1;
    if (run.contentUntil === null) {
      const started = db
        .prepare('UPDATE swarm_runs SET content_until = ? WHERE owner = ? AND id = ? AND content_until IS NULL')
        .bind(contentUntil, run.owner, run.id);
      // The attached files of a private run go with it, so they cannot be read for longer either.
      const attached = db
        .prepare(
          `UPDATE artifacts SET expires_at = MIN(expires_at, ?) WHERE owner = ?
             AND id IN (SELECT artifact_id FROM swarm_files WHERE run_id = ? AND direction = 'input')`,
        )
        .bind(contentUntil, run.owner, run.id);
      await db.batch(run.request.privacy === 'private' ? [started, attached] : [started]);
    }
    const held = holds(run, lease);
    if (row) {
      let outcome: Awaited<ReturnType<typeof collect>>;
      try {
        outcome = await collect(run, row, row.kind === 'log' ? logsUntil : contentUntil, lease);
      } catch (error) {
        // To the back of the queue, so that one file never holds up the others.
        await db
          .prepare(`UPDATE swarm_files SET tries = tries + 1 WHERE run_id = ? AND ref = ? AND ${held.sql}`)
          .bind(row.run_id, row.ref, ...held.params)
          .run();
        if (now() >= contentUntil) return beginDeletion(run);
        throw error;
      }
      // Another caller goes on from here. The wait only counts if this one holds the run after all.
      if (outcome === 'not_held') return { state: 'open', next: retryAt(run) };
      if (outcome === 'deleted') {
        // Its time is over now, so a later step erases it and confirms that. Doing it here as well
        // would cost more queries than one step may take.
        await setFile(row, held, { state: 'ready', until: now() }).run();
        return { state: 'open', next: now() };
      }
      if (!last) return { state: 'open', next: now() };
    }
    await db
      .prepare(
        `UPDATE swarm_runs SET content_state = 'kept'
         WHERE owner = ? AND id = ? AND content_state = 'open' AND content_next_at = ?`,
      )
      .bind(run.owner, run.id, lease)
      .run();
    return { state: 'kept', next: now() };
  }

  /**
   * End access to everything at once: the text leaves the database and the files leave the artifact
   * list in one transaction. Their bytes follow, each confirmed. Attached files belong to the caller
   * and are only deleted with a private run, which said so before it was approved. While files still
   * come in, the caller storing one gets the rest of its lease to notice; it can settle nothing any
   * more, and a write that lands even later is found by its key.
   */
  async function beginDeletion(run: StoredRun): Promise<Step> {
    const at = now();
    const mine = run.request.privacy === 'private' ? '' : " AND direction = 'output'";
    const over = 'EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ? AND id = ? AND content_state = ?)';
    const purging: SqlValue[] = [run.owner, run.id, 'purging'];
    const reason = bareReason(run.reason);
    await db.batch([
      db
        .prepare(
          `UPDATE swarm_runs SET content_state = 'purging', content_until = ?, content_tries = 0,
             content_next_at = CASE content_state WHEN 'kept' THEN ? ELSE MIN(COALESCE(content_next_at, ?), ?) END,
             request = ?, reason = ?, installation_id = NULL, connected_tools = NULL,
             snapshot = CASE WHEN snapshot IS NULL THEN NULL
               ELSE json_set(snapshot, '$.assignments', json('[]'), '$.reason', json(?)) END
           WHERE owner = ? AND id = ? AND content_state IN ('open', 'kept') AND phase IN ('reconciling', 'ended')`,
        )
        .bind(
          at,
          at,
          at,
          at + SWARM_LIMITS.contentLeaseMs,
          JSON.stringify(bareRequest(run.request)),
          reason && JSON.stringify(reason),
          JSON.stringify(reason),
          run.owner,
          run.id,
        ),
      db
        .prepare(
          `UPDATE swarm_approvals SET terms = json_remove(json_set(terms, '$.goal', 'Deleted', '$.instructions',
             'Deleted', '$.repository', NULL, '$.files', json('[]')), '$.tasks', '$.drafts', '$.tools'), installation_id = NULL WHERE owner = ? AND id = ? AND ${over}`,
        )
        .bind(run.owner, run.approvalId, ...purging),
      db
        .prepare(
          `UPDATE jobs SET result = CASE WHEN result IS NULL THEN NULL ELSE ? END,
             error = CASE WHEN error IS NULL THEN NULL ELSE ? END WHERE owner = ? AND id = ? AND ${over}`,
        )
        .bind(
          JSON.stringify({ runId: run.id, state: run.state, reason }),
          JSON.stringify(jobError('outcome_unknown', 'The details were deleted')),
          run.owner,
          run.jobId,
          ...purging,
        ),
      db
        .prepare(
          `UPDATE artifacts SET status = 'deleted', updated_at = ?, expires_at = ? WHERE owner = ? AND status <> 'deleted'
             AND id IN (SELECT artifact_id FROM swarm_files WHERE run_id = ?${mine}) AND ${over}`,
        )
        .bind(at, at, run.owner, run.id, ...purging),
    ]);
    return { state: 'purging', next: at };
  }

  /** Delete one file and confirm it, then forget what it was called and what it held. */
  async function erase(run: StoredRun, row: FileRow): Promise<void> {
    if (row.direction === 'output' || run.request.privacy === 'private') {
      // Without file storage the row stays, so the deletion is still owed when it is back.
      if (!artifacts && row.state !== 'refused') throw new Error('File storage is not available');
      await artifacts?.erase(run.owner, row.artifact_id);
    }
    await db
      .prepare(
        `UPDATE swarm_files SET state = 'deleted', reason = NULL, name = '', sha256 = '', until = NULL, updated_at = ?
         WHERE run_id = ? AND ref = ?`,
      )
      .bind(now(), row.run_id, row.ref)
      .run();
  }

  /**
   * Ask the runtime to delete its copies and keep its report. True when nothing is left to ask: it
   * confirmed, it never had the run, or its own record has expired. What it said last then stands.
   */
  async function deleteAtRuntime(run: StoredRun): Promise<boolean> {
    if (run.submittedAt === null || (run.runtimePurge && isPurged(run.runtimePurge))) return true;
    if (!runtime.files || now() >= run.expiresAt) return true;
    // The runtime still answers for the cost of a run that is being cleared up.
    if (run.phase !== 'ended') return false;
    const answer = await runtime.files.purge({ as: 'owner', owner: run.owner }, run.id);
    if (!answer.ok) return !answer.error.retryable && answer.error.code !== 'state_conflict';
    const evidence = withEarlier(answer.evidence, run.runtimePurge);
    await db
      .prepare('UPDATE swarm_runs SET runtime_purge = ? WHERE owner = ? AND id = ?')
      .bind(JSON.stringify(evidence), run.owner, run.id)
      .run();
    return isPurged(evidence);
  }

  async function step(run: StoredRun, lease: number): Promise<Step> {
    if (!isOver(run)) return { state: run.contentState, next: null };
    const isPrivate = run.request.privacy === 'private';
    if (run.contentState === 'open') {
      if (isPastWindow(run)) return beginDeletion(run);
      const stopped = run.state === 'cancelled' || run.ending === 'cancel' || run.ending === 'revoke';
      return isPrivate && stopped ? beginDeletion(run) : store(run, lease);
    }
    if (run.contentState === 'kept') {
      const until = run.contentUntil ?? now();
      if (now() >= until) return beginDeletion(run);
      const rows = (await filesOf(run)).filter((row) => row.direction === 'output' && row.until !== null);
      const due = rows.find((row) => (row.until ?? 0) <= now());
      if (due) {
        await erase(run, due);
        return { state: 'kept', next: now() };
      }
      const next = Math.min(until, ...rows.map((row) => row.until ?? until));
      if (isPrivate && !(await deleteAtRuntime(run))) return { state: 'kept', next: Math.min(next, retryAt(run)) };
      return { state: 'kept', next };
    }
    if (run.contentState === 'purging') {
      const rows = (await filesOf(run)).filter((row) => row.state !== 'deleted').sort((a, b) => a.tries - b.tries);
      const row = rows[0];
      if (row) {
        try {
          await erase(run, row);
        } catch (error) {
          await db
            .prepare('UPDATE swarm_files SET tries = tries + 1 WHERE run_id = ? AND ref = ?')
            .bind(row.run_id, row.ref)
            .run();
          throw error;
        }
        if (rows.length > 1) return { state: 'purging', next: now() };
      }
      const deleted = await db
        .prepare(
          `UPDATE swarm_runs SET content_state = 'purged'
           WHERE owner = ? AND id = ? AND content_state = 'purging' AND content_next_at = ?`,
        )
        .bind(run.owner, run.id, lease)
        .run();
      // Whoever holds the run now confirms the deletion again and reports it.
      if (deleted.meta.changes === 0) return { state: 'purging', next: now() };
      await deps.audit.record(
        { subject: run.owner, clientId: run.clientId, scopes: [], kind: 'system', expiresAt: 0 } satisfies Principal,
        { action: 'swarm.run.content_deleted', outcome: 'success', target: run.id },
      );
      return { state: 'purged', next: now() };
    }
    return { state: 'purged', next: (await deleteAtRuntime(run)) ? null : retryAt(run) };
  }

  const reload = async (run: StoredRun): Promise<StoredRun> => {
    const row = await db
      .prepare('SELECT * FROM swarm_runs WHERE owner = ? AND id = ?')
      .bind(run.owner, run.id)
      .first<RunRow>();
    return row ? toRun(row) : run;
  };

  /** Take the next step of a run, unless it is not due or another caller is at it. */
  async function advance(run: StoredRun): Promise<boolean> {
    const due = run.contentNextAt;
    if (due === null || due > now()) return false;
    const lease = now() + SWARM_LIMITS.contentLeaseMs;
    const claimed = await db
      .prepare('UPDATE swarm_runs SET content_next_at = ? WHERE owner = ? AND id = ? AND content_next_at = ?')
      .bind(lease, run.owner, run.id, due)
      .run();
    if (claimed.meta.changes === 0) return false;
    // A deletion asked for in the meantime is due at once, whatever this step found. No wait goes past
    // the end of the window, and a deletion that is late already is tried again soon.
    const release = ({ state, next }: Step, tries: number) =>
      db
        .prepare(
          `UPDATE swarm_runs SET content_tries = ?1, content_next_at = CASE
             WHEN content_state <> ?2 THEN ?4
             WHEN content_until IS NULL OR content_state NOT IN ('open', 'kept') THEN ?3
             WHEN content_until > ?4 THEN MIN(?3, content_until)
             ELSE MIN(?3, ?5) END
           WHERE owner = ?6 AND id = ?7 AND content_next_at = ?8`,
        )
        .bind(tries, state, next, now(), now() + SWARM_LIMITS.contentRetryMs, run.owner, run.id, lease)
        .run();
    try {
      const done = await step(run, lease);
      // Waiting for something counts as a failed try; moving on starts over.
      const waits = done.next !== null && done.next > now();
      await release(done, waits ? run.contentTries + 1 : 0);
      return true;
    } catch (error) {
      await release({ state: run.contentState, next: retryAt(run) }, run.contentTries + 1);
      throw error;
    }
  }

  /** Delete skill copies nothing names. One that stays for now ends with its own expiry. */
  async function dropSkills(owner: string, ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      try {
        await artifacts?.erase(owner, id);
      } catch (error) {
        logFailure('gateway.swarm', 'skill_drop_failed', error);
      }
    }
  }

  return {
    advance,

    /** Take a few steps now, for a caller who looks at the run. The scheduled pass does the rest. */
    async settle(run: StoredRun): Promise<StoredRun> {
      let latest = run;
      try {
        for (let steps = 0; steps < SWARM_LIMITS.contentStepsPerRead; steps += 1) {
          if (!(await advance(latest))) break;
          latest = await reload(latest);
        }
        return latest;
      } catch (error) {
        logFailure('gateway.swarm', 'content_deferred', error);
        return reload(latest).catch(() => latest);
      }
    },

    /** Runs of every owner with a step to take, longest waiting first. */
    async due(limit: number): Promise<StoredRun[]> {
      const { results } = await db
        .prepare('SELECT * FROM swarm_runs WHERE content_next_at <= ? ORDER BY content_next_at LIMIT ?')
        .bind(now(), limit)
        .all<RunRow>();
      return results.map(toRun);
    },

    /**
     * The run as its viewer may see it: without content once its time is over, deleted or not, and
     * without content for a client whose access the owner ended.
     */
    served: (run: StoredRun, toOwner: boolean): StoredRun =>
      isPastWindow(run) || (run.withheld && !toOwner) ? withoutContent(run) : run,

    /** Every file of a run as it is now. The caller can delete a file, and an upload can expire, by itself. */
    async view(run: StoredRun): Promise<RunFileView[]> {
      const { results } = await db
        .prepare(
          `SELECT f.*, a.id IS NOT NULL AND a.status <> 'deleted' AND a.expires_at > ? AS here,
             a.expires_at AS ends
           FROM swarm_files f LEFT JOIN artifacts a ON a.id = f.artifact_id AND a.owner = f.owner
           WHERE f.run_id = ? AND f.owner = ? ORDER BY f.direction, f.created_at, f.rowid`,
        )
        .bind(now(), run.id, run.owner)
        .all<FileRow & { here: number; ends: number | null }>();
      const allGone = isDeleted(run);
      return results.map((row) => {
        const stored = row.state === 'ready' || row.state === 'quarantined';
        const state = allGone || (stored && row.here === 0) ? 'deleted' : row.state;
        return {
          artifactId: state === 'ready' ? row.artifact_id : null,
          direction: row.direction,
          assignmentId: row.assignment_id,
          kind: row.kind,
          name: allGone ? '' : row.name,
          mediaType: row.media_type,
          bytes: row.bytes,
          sha256: allGone ? '' : row.sha256,
          version: row.version,
          state,
          reason: state === 'deleted' ? null : row.reason,
          expiresAt: state === 'deleted' ? null : state === 'ready' ? row.ends : row.until,
        };
      });
    },

    /** The bytes of one ready file, for the owner. Any other file is not told apart from an unknown one. */
    async read(run: StoredRun, artifactId: string): Promise<SwarmResult<RunFileBytes>> {
      if (isPastWindow(run) || isDeleted(run)) return fail('content_deleted', 'The files of this run were deleted');
      const file = (await this.view(run)).find((candidate) => candidate.artifactId === artifactId);
      const record = file && artifacts ? await findOwnedArtifact(db, run.owner, artifactId, now()) : null;
      if (!file || !artifacts || !record) return notFound('file');
      try {
        const bytes = await artifacts.readBytes(record);
        return bytes ? { ok: true, value: { name: file.name, bytes } } : notFound('file');
      } catch (error) {
        logFailure('gateway.swarm', 'file_read_failed', error);
        return fail('runtime_unavailable', 'The file could not be read just now');
      }
    },

    /** Delete the content of a finished run now instead of on schedule. */
    async delete(run: StoredRun): Promise<StoredRun> {
      if (!isDeleted(run)) await beginDeletion(run);
      return this.settle(await reload(run));
    },

    /**
     * Describe the files a caller wants to attach. Only its own, finalized and unexpired uploads
     * count, and none that holds an obvious credential, since the agent's providers see them.
     */
    async attach(
      principal: JobPrincipal,
      ids: readonly string[],
      fileReading?: typeof DOCUMENTS.version,
    ): Promise<SwarmResult<TermsFile[]>> {
      if (ids.length === 0) return { ok: true, value: [] };
      if (!artifacts || !runtime.files) return fail('files_unavailable', 'Files cannot be attached here');
      const records = await findArtifactsForPrincipal(db, principal, ids, now());
      const files: TermsFile[] = [];
      if (fileReading) {
        const sources = records.filter((r) => DocumentType.safeParse(r.mimeType).success);
        if (
          !deps.documentReader ||
          !sources.length ||
          sources.some((r) => r.size > DOCUMENTS.bytes) ||
          sources.reduce((total, r) => total + r.size, 0) > DOCUMENTS.totalBytes
        )
          return fail('file_not_usable', 'Expected a supported upload up to 10 MiB, or 20 MiB in total');
      }
      for (const id of ids) {
        const record = records.find((candidate) => candidate.id === id);
        if (record?.status !== 'ready' || record.sha256 === null || record.origin === 'diagnostics') {
          return fail('file_not_usable', `No usable file ${id}`);
        }
        const { filename: name } = await artifacts.view(record);
        const extract = fileReading && DocumentType.safeParse(record.mimeType).success;
        if (record.size < 1 || record.size > (extract ? DOCUMENTS.bytes : CONTRACT_LIMITS.inputBytes)) {
          return fail('file_not_usable', `${name} must have 1 to ${CONTRACT_LIMITS.inputBytes} bytes`);
        }
        if (files.some((file) => file.name === name)) return fail('file_not_usable', `Two files are called ${name}`);
        const bytes = await artifacts.readBytes(record);
        if (!bytes) return fail('file_not_usable', `${name} can no longer be read`);
        if (extract) {
          const doc = deps.documentReader && (await documentTranscript(deps.documentReader, record, bytes));
          if (!doc || record.expiresAt <= now()) return fail('file_not_usable', 'Document could not be read safely');
          files.push({
            id,
            name,
            mediaType: 'text/plain',
            bytes: doc.transcript.length,
            sha256: doc.sha256,
            source: doc.source,
          });
          continue;
        }
        if (rawDocument(record.mimeType, bytes))
          return fail(
            'file_not_usable',
            'PDF, PNG and JPEG files require the correct media type and explicit text extraction. You can also attach UTF-8 text.',
          );
        const finding = scan(bytes);
        if (finding === 'scan_failed') return fail('file_not_usable', `${name} could not be checked for credentials`);
        if (finding) return fail('file_holds_secret', `${name} holds what looks like a credential`);
        files.push({ id, name, mediaType: record.mimeType, bytes: record.size, sha256: record.sha256 });
      }
      if (files.reduce((sum, file) => sum + file.bytes, 0) > CONTRACT_LIMITS.inputTotalBytes) {
        return fail(
          'file_not_usable',
          `Attached files are limited to ${CONTRACT_LIMITS.inputTotalBytes} bytes together`,
        );
      }
      return { ok: true, value: files };
    },

    /** Whether files, and so the snapshots of skills, can go to a run here. */
    canMove,

    dropSkills,

    /** Store the snapshot of a skill for a run, as a file of the caller's that ends by `expiresAt`. */
    async keepSkill(principal: JobPrincipal, bundle: SkillBundle, expiresAt: number): Promise<SwarmResult<string>> {
      if (!artifacts) return fail('files_unavailable', 'Skills cannot go into a run here');
      const id = newArtifactId();
      try {
        const kept = await artifacts.keepRunFile({
          id,
          principal,
          filename: bundle.name,
          mimeType: 'application/json',
          sha256: bundle.sha256,
          bytes: bundle.bytes,
          expiresAt,
          quota: SWARM_LIMITS.fileQuota,
          hold: {
            guard: { sql: '1', params: [] },
            until: now() + SWARM_LIMITS.contentLeaseMs,
            watchMs: SWARM_LIMITS.contentWriteWatchMs,
            settled: () => [],
          },
        });
        if (kept.status === 'ready') return { ok: true, value: id };
        await dropSkills(principal.owner, [id]);
        return fail('file_not_usable', `The skill ${bundle.name} could not be stored`);
      } catch (error) {
        logFailure('gateway.swarm', 'skill_store_failed', error);
        await dropSkills(principal.owner, [id]);
        return fail('runtime_unavailable', 'File storage did not answer');
      }
    },

    /** Hand the attached files to the runtime, each checked again: approval may have taken a while. */
    async send(run: StoredRun): Promise<SwarmError | null> {
      const inputs = run.request.inputs ?? [];
      if (inputs.length === 0) return null;
      if (!artifacts || !runtime.files) return swarmError('capability_denied', 'Files cannot be attached here');
      const { principal } = run.request;
      const records = await findArtifactsForPrincipal(db, principal, inputs.map(artifactIdOf), now());
      for (const input of inputs) {
        const record = records.find((candidate) => candidate.id === artifactIdOf(input));
        if (record?.status !== 'ready' || record.sha256 !== (input.source?.sha256 ?? input.sha256)) {
          return swarmError('invalid_request', `The attached file ${input.name} is no longer available`);
        }
        let bytes: Uint8Array | null;
        try {
          bytes = await artifacts.readBytes(record);
        } catch (error) {
          logFailure('gateway.swarm', 'input_read_failed', error);
          return swarmError('runtime_unavailable', 'File storage did not answer');
        }
        if (!bytes) return swarmError('invalid_request', `The attached file ${input.name} can no longer be read`);
        if (input.source) {
          const denied = swarmError('access_revoked', 'The document or its approved transcript is no longer available');
          const source = input.source;
          if (
            !deps.documentReader ||
            source.owner !== principal.owner ||
            source.runId !== run.id ||
            source.privacy !== run.request.privacy ||
            run.request.profile !== 'coding' ||
            !documentModel(run.request.model) ||
            !originalMatches(record, source, now())
          )
            return denied;
          const doc = await documentTranscript(deps.documentReader, record, bytes);
          if (
            !doc ||
            doc.sha256 !== input.sha256 ||
            doc.source.pages !== source.pages ||
            doc.source.method !== source.method
          )
            return denied;
          // A deletion or cancellation can arrive during extraction. Do not transfer its transcript.
          if (!(await createSwarmStore(db).documentAccess(principal.owner, run.id, now())).run) return denied;
          bytes = doc.transcript;
        } else if (rawDocument(record.mimeType, bytes)) {
          // Previously approved requests skip attach(). Never upgrade that consent to extraction.
          return swarmError('invalid_request', 'A raw document cannot be sent. Request text extraction in a new run.');
        }
        const sent = await runtime.files.putInput(principal, run.id, input, bytes);
        if (!sent.ok) return sent.error;
      }
      return null;
    },
  };
}

export type RunContent = ReturnType<typeof createRunContent>;

/** Who gets to see the content of a run, how long it lasts and what nobody here can promise. */
export interface DataHandlingView {
  privacy: SwarmTerms['privacy'];
  retention: SwarmTerms['retention'];
  /** Services outside the gateway that see content. Their own terms and retention apply. */
  sharedWith: { name: string; sees: string }[];
  notes: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
function lasting(ms: number): string {
  const [amount, unit] =
    ms % DAY_MS === 0
      ? [ms / DAY_MS, 'day']
      : ms % 3_600_000 === 0
        ? [ms / 3_600_000, 'hour']
        : [Math.round(ms / 60_000), 'minute'];
  return `${amount} ${unit}${amount === 1 ? '' : 's'}`;
}

const CI_FIX_SENTENCE = `When checks of a draft fail, the agent reads what they report and may push further commits to that draft, ${CI_FIX_ROUNDS} times at most and within the same spending limit; nothing is merged or marked ready`;

/** The GitHub Worker names a draft after its issue, and only without one after the goal. */
const draftOf = ({ tasks, repository }: SwarmTerms) =>
  tasks
    ? 'a draft pull request for each issue, with the title of the issue and a link to it'
    : repository?.issue
      ? 'a draft pull request with the title of the issue and a link to it'
      : 'a draft pull request with the start of the goal';

export function dataHandling(terms: SwarmTerms): DataHandlingView {
  const { retention, privacy } = terms;
  const content = lasting(retention.contentMs);
  const repository = terms.repository?.repository;
  const publishes = terms.capabilities.includes('repo.publish_draft');
  return {
    privacy,
    retention,
    sharedWith: [
      {
        name:
          terms.model.provider === 'openai-codex'
            ? 'OpenAI (ChatGPT)'
            : terms.model.provider === 'opencode-go'
              ? 'OpenCode Go'
              : 'DeepSeek',
        sees: 'Goal, instructions, files and everything the agent reads (model)',
      },
      { name: 'Swarm runtime and its sandbox host', sees: 'Goal, instructions, files and all work on them' },
      ...(terms.tools
        ? [
            {
              name: `Connected tools (${[...new Set(terms.tools.map(({ connection }) => connection))].join(', ')})`,
              sees: 'What the agent sends as arguments of the tools named in the plan',
            },
          ]
        : [{ name: 'Web search and visited sites', sees: 'Search terms and requested addresses' }]),
      ...(repository
        ? [
            {
              name: 'GitHub',
              sees: publishes
                ? `The finished change and ${draftOf(terms)} and the agent's summary, checks, open points and cost. Everyone who can read ${repository} can read them${terms.capabilities.includes('repo.update_draft') ? `. ${CI_FIX_SENTENCE}` : ''}${terms.reviewFeedback ? '. The same two attempts also cover changes requested by a reviewer with push access. Their review text goes to the AI model' : ''}`
                : `Access to ${repository}`,
            },
          ]
        : []),
    ],
    notes: [
      `The AI model is ${modelInWords(terms.model)}. No other model or provider takes over when it cannot be used.`,
      ...(terms.tools
        ? ['What the connected tools answer goes to that model and stays with the run like its results.']
        : []),
      ...(terms.model.provider === 'opencode-go'
        ? [
            "The run uses the allowance of your OpenCode Go subscription, or your paid balance there when you allow that. So that every limit still holds, its use is counted at DeepSeek's peak price; OpenCode's usage page shows what it really took.",
          ]
        : []),
      ...(terms.model.provider === 'openai-codex'
        ? [
            'This run uses your ChatGPT allowance. Swarm applies its simulated spending limits at the DeepSeek peak rate. Check ChatGPT for actual usage.',
          ]
        : []),
      privacy === 'private'
        ? `Take the files out within ${content} after the run: then goal, results and files are deleted here, attached files included. A cancelled run is deleted at once and keeps no results.`
        : `Goal, results and files are deleted here after ${content}, logs after ${lasting(retention.logsMs)}.`,
      ...(privacy === 'private' && terms.profile === 'coding'
        ? [
            'No workspace snapshots are taken. Recovery uses the last saved patch. Unsaved edits, processes and installed dependencies can be lost.',
          ]
        : []),
      privacy === 'private'
        ? `The runtime is asked to delete its copies as soon as the results are stored here; otherwise they expire within ${lasting(retention.runtimeMs)}.`
        : `The runtime deletes its record after ${lasting(retention.runtimeMs)}.`,
      `State, cost, approval and audit records without content stay ${lasting(retention.recordsMs)} or as long as the ledger and the audit log do.`,
      'Deleted content cannot be restored by request, but backups the operator keeps of the database can hold it until they expire.',
      'The gateway cannot check copies at the runtime, the sandbox host or the providers: it shows what the runtime reports, and their own retention applies.',
      ...skillLines(terms),
      ...terms.files.flatMap((file) =>
        file.source
          ? [
              `An offline reader extracts ${file.source.pages} page(s) from ${file.name}. The model receives extracted text only. Extraction adds no fee. Model tokens count toward the run limits.`,
            ]
          : [],
      ),
      ...(terms.repository ? ['Whatever is published to GitHub stays there.'] : []),
    ],
  };
}
