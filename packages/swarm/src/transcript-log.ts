import type { SyncSql } from './ports.js';
import { TRANSCRIPT_LIMITS, type TranscriptDraft, type TranscriptEntry, type TranscriptPage } from './transcript.js';

/** How long after a read somebody is still taken to be watching. */
export const TRANSCRIPT_WATCH_MS = 15_000;
/** The stored characters of one answer. It always holds at least one entry. */
const PAGE_CHARS = 1024 * 1024;

export const TRANSCRIPT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS swarm_transcript (
     run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, entry_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
     born INTEGER NOT NULL, seq INTEGER NOT NULL, chars INTEGER NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL,
     PRIMARY KEY (run_id, attempt_id, entry_id))`,
  'CREATE INDEX IF NOT EXISTS swarm_transcript_after ON swarm_transcript (run_id, seq)',
  'CREATE INDEX IF NOT EXISTS swarm_transcript_assignment ON swarm_transcript (run_id, assignment_id, born)',
  `CREATE TABLE IF NOT EXISTS swarm_transcript_run (
     run_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL, trimmed INTEGER NOT NULL)`,
];

interface Row {
  attempt_id: string;
  entry_id: string;
  assignment_id: string;
  /** The `seq` of the first write, so the order in which entries are dropped. */
  born: number;
  seq: number;
  chars: number;
  /** 1 for what says how an attempt is now: its status and its changes. */
  status: number;
  body: string;
}
interface Counter {
  last_seq: number;
  trimmed: number;
}
type Size = Pick<Row, 'attempt_id' | 'entry_id' | 'chars' | 'status'>;

/** Where the entries of one run are kept. */
interface Shelf {
  counter(): Counter;
  setCounter(counter: Counter): void;
  get(attemptId: string, entryId: string): Row | undefined;
  put(row: Row): void;
  remove(attemptId: string, entryId: string): void;
  /** The oldest first. */
  sizes(assignmentId: string): Size[];
  after(seq: number, limit: number): Row[];
}

function sqlShelf(sql: SyncSql, runId: string): Shelf {
  return {
    counter: () =>
      sql.all<Counter>('SELECT last_seq, trimmed FROM swarm_transcript_run WHERE run_id = ?', runId)[0] ?? {
        last_seq: 0,
        trimmed: 0,
      },
    setCounter: ({ last_seq, trimmed }) => {
      sql.all('INSERT OR REPLACE INTO swarm_transcript_run VALUES (?, ?, ?)', runId, last_seq, trimmed);
    },
    get: (attemptId, entryId) =>
      sql.all<Row>(
        'SELECT * FROM swarm_transcript WHERE run_id = ? AND attempt_id = ? AND entry_id = ?',
        runId,
        attemptId,
        entryId,
      )[0],
    put: (row) => {
      sql.all(
        'INSERT OR REPLACE INTO swarm_transcript VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        runId,
        row.attempt_id,
        row.entry_id,
        row.assignment_id,
        row.born,
        row.seq,
        row.chars,
        row.status,
        row.body,
      );
    },
    remove: (attemptId, entryId) => {
      sql.all(
        'DELETE FROM swarm_transcript WHERE run_id = ? AND attempt_id = ? AND entry_id = ?',
        runId,
        attemptId,
        entryId,
      );
    },
    sizes: (assignmentId) =>
      sql.all<Size>(
        `SELECT attempt_id, entry_id, chars, status FROM swarm_transcript WHERE run_id = ? AND assignment_id = ?
         ORDER BY born`,
        runId,
        assignmentId,
      ),
    after: (seq, limit) =>
      sql.all<Row>(
        'SELECT * FROM swarm_transcript WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?',
        runId,
        seq,
        limit,
      ),
  };
}

interface Kept {
  /** When this memory began: a writer told another value than before knows that what it wrote is gone. */
  since: number;
  counter: Counter;
  rows: Map<string, Row>;
}

function memoryShelf({ rows, ...kept }: Kept, keep: (counter: Counter) => void): Shelf {
  let { counter } = kept;
  const key = (attemptId: string, entryId: string) => JSON.stringify([attemptId, entryId]);
  return {
    counter: () => counter,
    setCounter: (next) => {
      counter = next;
      keep(next);
    },
    get: (attemptId, entryId) => rows.get(key(attemptId, entryId)),
    put: (row) => void rows.set(key(row.attempt_id, row.entry_id), row),
    remove: (attemptId, entryId) => void rows.delete(key(attemptId, entryId)),
    sizes: (assignmentId) =>
      [...rows.values()].filter((row) => row.assignment_id === assignmentId).sort((a, b) => a.born - b.born),
    after: (seq, limit) =>
      [...rows.values()]
        .filter((row) => row.seq > seq)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit),
  };
}

/**
 * The transcripts of runs, apart from their state and events. The content of a private run is only
 * held in memory, so it is gone when the object that runs it restarts. Who may write or read is for
 * the caller to check.
 */
export class TranscriptLog {
  private readonly memory = new Map<string, Kept>();
  private readonly readAt = new Map<string, number>();
  /** Runs whose current watcher was given entries. */
  private readonly handedOut = new Set<string>();

  constructor(
    private readonly sql: SyncSql,
    private readonly now: () => number,
  ) {}

  /**
   * Add or replace entries of one attempt. Writing the same content again changes nothing. `kept` names the
   * memory that holds a private run.
   */
  write(
    runId: string,
    writer: { assignmentId: string; attemptId: string },
    drafts: readonly TranscriptDraft[],
    isPrivate: boolean,
  ): { watched: boolean; kept?: number } {
    const read = this.readAt.get(runId);
    const watched = read !== undefined && this.now() - read < TRANSCRIPT_WATCH_MS;
    const shelf = this.shelf(runId, isPrivate);
    const since = isPrivate ? this.memory.get(runId)?.since : undefined;
    const answer = { watched, ...(since !== undefined && { kept: since }) };
    if (drafts.length === 0) return answer;
    const counter = { ...shelf.counter() };
    for (const draft of drafts) {
      const before = shelf.get(writer.attemptId, draft.id);
      const body = JSON.stringify(draft);
      // A repeat differs at most in when it was made, and no reader needs it again.
      if (before && withoutTime(before.body) === withoutTime(body)) continue;
      counter.last_seq += 1;
      shelf.put({
        attempt_id: writer.attemptId,
        entry_id: draft.id,
        assignment_id: writer.assignmentId,
        born: before?.born ?? counter.last_seq,
        seq: counter.last_seq,
        chars: body.length,
        status: draft.kind === 'status' || draft.kind === 'changes' ? 1 : 0,
        body,
      });
    }
    const sizes = shelf.sizes(writer.assignmentId);
    let total = sizes.reduce((sum, row) => sum + row.chars, 0);
    for (const row of sizes) {
      if (total <= TRANSCRIPT_LIMITS.assignmentChars) break;
      // The current state of the attempt that writes is not history.
      if (row.status && row.attempt_id === writer.attemptId) continue;
      shelf.remove(row.attempt_id, row.entry_id);
      total -= row.chars;
      counter.trimmed = 1;
    }
    shelf.setCounter(counter);
    return answer;
  }

  read(runId: string, after: number, isPrivate: boolean): TranscriptPage & { began: boolean } {
    const last = this.readAt.get(runId);
    if (last === undefined || this.now() - last >= TRANSCRIPT_WATCH_MS) this.handedOut.delete(runId);
    this.readAt.set(runId, this.now());
    const shelf = this.shelf(runId, isPrivate);
    const rows = shelf.after(after, TRANSCRIPT_LIMITS.page + 1);
    const entries: TranscriptEntry[] = [];
    let chars = 0;
    for (const row of rows.slice(0, TRANSCRIPT_LIMITS.page)) {
      chars += row.chars;
      if (chars > PAGE_CHARS && entries.length > 0) break;
      const draft = JSON.parse(row.body) as TranscriptDraft;
      entries.push({ ...draft, assignmentId: row.assignment_id, attemptId: row.attempt_id, seq: row.seq });
    }
    // Not the same as beginning to watch: the first reads may find nothing yet.
    const began = entries.length > 0 && !this.handedOut.has(runId);
    if (began) this.handedOut.add(runId);
    return {
      entries,
      next: entries.at(-1)?.seq ?? after,
      more: rows.length > entries.length,
      trimmed: shelf.counter().trimmed === 1,
      began,
    };
  }

  /** Forget what is held in memory. The rows are deleted with the other content of the run. */
  forget(runId: string): void {
    this.memory.delete(runId);
    this.readAt.delete(runId);
    this.handedOut.delete(runId);
  }

  private shelf(runId: string, isPrivate: boolean): Shelf {
    if (!isPrivate) return sqlShelf(this.sql, runId);
    let kept = this.memory.get(runId);
    // The count starts at the clock, so a reader's place from before a restart is not ahead of it.
    if (!kept) {
      kept = { since: this.now(), counter: { last_seq: this.now(), trimmed: 0 }, rows: new Map() };
      this.memory.set(runId, kept);
    }
    const held = kept;
    return memoryShelf(held, (counter) => {
      held.counter = counter;
    });
  }
}

function withoutTime(body: string): string {
  return body.replace(/"at":\d+/, '');
}
