import { type AssignmentRequest, CONTRACT_LIMITS, type MessageDraft } from './contracts.js';
import { refuse } from './errors.js';
import type { PeerMessage, SendResult, SyncSql } from './ports.js';
import { withoutSecrets } from './secrets.js';

/** What others see of a message before they ask for all of it. */
const SHORT_CHARS = 200;
/** Everything that a model may read as the end of a line. */
export const LINE_END = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/;
const INSTEAD = 'Nothing was sent. Say it in your summary instead';

export const MESSAGE_SCHEMA = [
  // No recipient means the whole group. Only decisions have a topic and a version.
  `CREATE TABLE IF NOT EXISTS swarm_message (
     run_id TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, team TEXT NOT NULL, sender TEXT NOT NULL,
     recipient TEXT, topic TEXT COLLATE NOCASE, version INTEGER, content TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY (run_id, id))`,
  'CREATE UNIQUE INDEX IF NOT EXISTS swarm_message_decision ON swarm_message (run_id, team, topic, version)',
];

type Content = Omit<MessageDraft, 'id'>;
interface MessageRow {
  id: string;
  seq: number;
  sender: string;
  recipient: string | null;
  topic: string | null;
  version: number | null;
  content: string;
  replaced: number;
}

/** One assignment among those it is linked with. */
export interface Member {
  runId: string;
  id: string;
  /** With itself, as {@link linkedGroup} gives it. Empty when it is linked to no other. */
  group: readonly AssignmentRequest[];
}

/** The assignments that dependencies connect with this one, directly or through others, and itself. */
export function linkedGroup(assignments: readonly AssignmentRequest[], id: string): AssignmentRequest[] {
  const group = new Set([id]);
  // A set also visits what is added while it is walked.
  for (const member of group) {
    for (const other of assignments) {
      if (other.dependsOn.includes(member)) group.add(other.id);
      if (other.id === member) for (const needed of other.dependsOn) group.add(needed);
    }
  }
  return group.size > 1 ? assignments.filter((assignment) => group.has(assignment.id)) : [];
}

/**
 * What linked assignments tell each other. The coordinator calls it inside its own transactions, after
 * it checked the attempt. Nothing here starts, wakes or ends work.
 */
export class Mailbox {
  private readonly sql: SyncSql;

  constructor(sql: SyncSql) {
    this.sql = sql;
  }

  /** Store a message. One that is stored already gives its first outcome again, and `isNew` is false. */
  send(
    member: Member,
    draft: MessageDraft,
    now: number,
    may: { hasEnded: (assignmentId: string) => boolean; readFile: (artifactId: string) => boolean },
  ): SendResult<{ isNew: boolean }> {
    const { runId, id: sender, group } = member;
    const team = group[0]?.id;
    if (!team) return refuse('capability_denied', 'This work is linked to no other, so it has nobody to write to');
    const { id, ...written } = draft;
    const { to, files = [], corrects, basedOn } = written;
    const topic = written.topic === undefined ? undefined : withoutSecrets(written.topic);
    const content = JSON.stringify({ ...written, text: withoutSecrets(written.text), topic } satisfies Content);

    const [known] = this.sql.all<{ sender: string; version: number | null; content: string }>(
      'SELECT sender, version, content FROM swarm_message WHERE run_id = ? AND id = ?',
      runId,
      id,
    );
    if (known) {
      return known.sender === sender && known.content === content
        ? { ok: true, version: known.version, isNew: false }
        : refuse('idempotency_conflict', 'This message id was used for another message');
    }

    const others = group.map((assignment) => assignment.id).filter((other) => other !== sender);
    if (to !== null && !others.includes(to)) return refuse('not_found', 'This work is linked to no task of that id');
    const readers = (to === null ? others : [to]).filter((other) => !may.hasEnded(other));
    if (readers.length === 0) return refuse('state_conflict', `That work has ended and reads nothing more. ${INSTEAD}`);
    if (corrects !== undefined && !this.find(member, corrects)) {
      return refuse('not_found', 'There is no message of that id to correct');
    }
    if (!files.every(may.readFile)) {
      return refuse('capability_denied', 'This work was given no result file of one of these names. Nothing was sent');
    }
    const decided = topic === undefined ? null : this.decide(member, topic, basedOn);
    if (decided && !decided.ok) return decided;
    const full = this.overLimit(member, to, readers);
    if (full) return refuse('limit_reached', `${full}. ${INSTEAD}`);

    const version = decided?.version ?? null;
    this.sql.all(
      `INSERT INTO swarm_message
       SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ? FROM swarm_message WHERE run_id = ?`,
      runId,
      id,
      team,
      sender,
      to,
      topic ?? null,
      version,
      content,
      now,
      runId,
    );
    return { ok: true, version, isNew: true };
  }

  /**
   * The short form of what others wrote to this assignment after `seen`, oldest first. A decision that a
   * later version replaced is left out, because that version is there too.
   */
  unread(member: Member, seen: number): PeerMessage[] {
    return this.visible(member)
      .filter(({ sender, seq, replaced }) => sender !== member.id && seq > seen && !replaced)
      .map((row) => shown(member, row, true));
  }

  /** The short form of everything this assignment may read, with its own messages. */
  list(member: Member): PeerMessage[] {
    return this.visible(member).map((row) => shown(member, row, true));
  }

  /** All of one message; undefined when there is none, or none for this assignment. */
  find(member: Member, id: string): PeerMessage | undefined {
    const row = this.visible(member).find((message) => message.id === id);
    return row && shown(member, row, false);
  }

  /** Whether a message this assignment may read names the file. */
  names(member: Member, artifactId: string): boolean {
    return this.visible(member).some((row) => contentOf(row).files?.includes(artifactId));
  }

  private visible({ runId, id, group }: Member): MessageRow[] {
    const team = group[0]?.id;
    if (!team) return [];
    return this.sql.all<MessageRow>(
      `SELECT id, seq, sender, recipient, topic, version, content, EXISTS (
         SELECT 1 FROM swarm_message AS later WHERE later.run_id = message.run_id AND later.team = message.team
           AND later.topic = message.topic AND later.version > message.version) AS replaced
       FROM swarm_message AS message
       WHERE run_id = ? AND team = ? AND (recipient IS NULL OR recipient = ? OR sender = ?) ORDER BY seq`,
      runId,
      team,
      id,
      id,
    );
  }

  /** The version of a new decision. Only its author may replace one, and has to know the current version. */
  private decide(member: Member, topic: string, basedOn: number | undefined): SendResult {
    const [found] = this.sql.all<{ id: string }>(
      'SELECT id FROM swarm_message WHERE run_id = ? AND team = ? AND topic = ? ORDER BY version DESC LIMIT 1',
      member.runId,
      member.group[0]?.id ?? '',
      topic,
    );
    // A decision goes to the whole group, so this member may read it.
    const current = found && this.find(member, found.id);
    if (!current) {
      if (basedOn === undefined) return { ok: true, version: 1 };
      return refuse('state_conflict', 'There is no decision on this topic yet. Leave basedOn out');
    }
    const version = current.version ?? 0;
    // What an agent wrote stays out of the error, which is shown as the word of the run.
    if (current.from !== member.id) {
      const advice = `Another task decided this. Send a correction of message ${current.id} if it is wrong`;
      return { ...refuse('capability_denied', advice), current };
    }
    if (version !== basedOn) {
      return { ...refuse('state_conflict', `The current version is ${version}, in message ${current.id}`), current };
    }
    return { ok: true, version: version + 1 };
  }

  /** The limit that one more message would pass. */
  private overLimit({ runId, id, group }: Member, to: string | null, readers: readonly string[]): string | null {
    const { messagesPerSender, messagesToEveryone, messagesPerRecipient } = CONTRACT_LIMITS;
    const sent = this.sql.all<{ sender: string; recipient: string | null }>(
      'SELECT sender, recipient FROM swarm_message WHERE run_id = ? AND team = ?',
      runId,
      group[0]?.id ?? '',
    );
    const own = sent.filter(({ sender }) => sender === id);
    if (own.length >= messagesPerSender) return `This task has sent its ${messagesPerSender} messages`;
    if (to === null && own.filter(({ recipient }) => recipient === null).length >= messagesToEveryone) {
      return `This task has sent its ${messagesToEveryone} messages to everyone`;
    }
    const full = readers.find((reader) => {
      const received = sent.filter((m) => m.sender !== reader && (m.recipient === null || m.recipient === reader));
      return received.length >= messagesPerRecipient;
    });
    return full === undefined ? null : `Task ${full} already has the ${messagesPerRecipient} messages it can get`;
  }
}

function contentOf({ content }: Pick<MessageRow, 'content'>): Content {
  return JSON.parse(content) as Content;
}

function shown({ group }: Member, row: MessageRow, isBrief: boolean): PeerMessage {
  const { kind, text, files = [], corrects = null } = contentOf(row);
  const line = (text.split(LINE_END, 1)[0] ?? '').slice(0, SHORT_CHARS);
  return {
    id: row.id,
    seq: row.seq,
    from: row.sender,
    fromTitle: group.find(({ id }) => id === row.sender)?.title ?? row.sender,
    to: row.recipient,
    kind,
    text: isBrief ? line : text,
    isShort: isBrief && line !== text,
    files,
    corrects,
    topic: row.topic,
    version: row.version,
    isReplaced: row.replaced === 1,
  };
}
