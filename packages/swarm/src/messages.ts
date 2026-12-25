import {
  type AssignmentRequest,
  CONTRACT_LIMITS,
  type MessageDraft,
  type RunMessage,
  type RunMessages,
} from './contracts.js';
import { refuse } from './errors.js';
import type { PeerMessage, SendResult, SyncSql } from './ports.js';
import { withoutSecrets } from './secrets.js';

/** What others see of a message before they ask for all of it. */
const SHORT_CHARS = 200;
/** Everything that a model may read as the end of a line. */
export const LINE_END = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/;
const INSTEAD = 'Nothing was sent. Say it in your summary instead';
const QUESTION_MINUTES = 10;
/** Kept free after the last moment for a reply, so that whoever asked can still use the rest of its time. */
const AFTER_REPLY_MS = 60_000;

export const MESSAGE_SCHEMA = [
  // No recipient means the whole group. Only decisions have a topic and a version.
  `CREATE TABLE IF NOT EXISTS swarm_message (
     run_id TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, team TEXT NOT NULL, sender TEXT NOT NULL,
     recipient TEXT, topic TEXT COLLATE NOCASE, version INTEGER, content TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY (run_id, id))`,
  'CREATE UNIQUE INDEX IF NOT EXISTS swarm_message_decision ON swarm_message (run_id, team, topic, version)',
  // Until when a question can be answered, and the message that did, also when it came too late.
  `CREATE TABLE IF NOT EXISTS swarm_question (
     run_id TEXT NOT NULL, id TEXT NOT NULL, answer_by INTEGER NOT NULL, reply TEXT, PRIMARY KEY (run_id, id))`,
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
  answer_by: number | null;
  at: number;
  /** Until when the question that this was the reply to could be answered. */
  reply_by: number | null;
}

/** A stored question, as whoever may wait for its answer needs it. */
export interface Question {
  id: string;
  sender: string;
  recipient: string;
  answerBy: number;
  /** Nobody waits for a late reply, but it is still the one that counts. */
  reply: 'in_time' | 'late' | null;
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
    may: {
      hasEnded: (assignmentId: string) => boolean;
      readFile: (artifactId: string) => boolean;
      /** When the sender's own work has to be over. */
      workEndsAt: number;
    },
  ): SendResult<{ isNew: boolean; to: string | null }> {
    const { runId, id: sender, group } = member;
    const team = group[0]?.id;
    if (!team) return refuse('capability_denied', 'This work is linked to no other, so it has nobody to write to');
    const { id, ...written } = draft;
    const { files = [], corrects, basedOn, answers } = written;
    const topic = written.topic === undefined ? undefined : withoutSecrets(written.topic);
    const content = JSON.stringify({ ...written, text: withoutSecrets(written.text), topic } satisfies Content);

    const [known] = this.sql.all<Pick<MessageRow, 'sender' | 'recipient' | 'version' | 'content'>>(
      'SELECT sender, recipient, version, content FROM swarm_message WHERE run_id = ? AND id = ?',
      runId,
      id,
    );
    if (known) {
      return known.sender === sender && known.content === content
        ? { ok: true, version: known.version, isNew: false, to: known.recipient }
        : refuse('idempotency_conflict', 'This message id was used for another message');
    }

    const asked = answers === undefined ? undefined : this.question(runId, answers);
    if (answers !== undefined && asked?.recipient !== sender) {
      return refuse('not_found', 'This work was asked no question of that id');
    }
    if (asked?.reply) {
      const current = this.visible(member).find((row) => contentOf(row).answers === answers);
      const refusal = refuse('state_conflict', 'You answered this question already, and the first reply counts');
      return { ...refusal, ...(current && { current: shown(member, current, false) }) };
    }
    const to = asked?.sender ?? written.to;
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
    const isQuestion = written.kind === 'question';
    const answerBy = Math.min(now + (written.minutes ?? QUESTION_MINUTES) * 60_000, may.workEndsAt - AFTER_REPLY_MS);
    if (isQuestion && answerBy <= now) {
      return refuse('state_conflict', 'No time is left for an answer. Nothing was sent. Go on without it');
    }
    // Whoever asked may sleep until this reply. The limit of questions bounds these too.
    const isAwaited = asked !== undefined && !isLate(now, asked.answerBy);
    const full = isAwaited ? null : this.overLimit(member, to, readers, isQuestion);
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
    if (isQuestion) this.sql.all('INSERT INTO swarm_question VALUES (?, ?, ?, NULL)', runId, id, answerBy);
    if (asked) this.sql.all('UPDATE swarm_question SET reply = ? WHERE run_id = ? AND id = ?', id, runId, asked.id);
    return { ok: true, version, isNew: true, to };
  }

  question(runId: string, id: string): Question | undefined {
    const [row] = this.sql.all<{ sender: string; recipient: string; answer_by: number; replied_at: number | null }>(
      `SELECT m.sender, m.recipient, q.answer_by, r.at AS replied_at FROM swarm_question q
       JOIN swarm_message m ON m.run_id = q.run_id AND m.id = q.id
       LEFT JOIN swarm_message r ON r.run_id = q.run_id AND r.id = q.reply WHERE q.run_id = ? AND q.id = ?`,
      runId,
      id,
    );
    if (!row) return undefined;
    const { sender, recipient, answer_by: answerBy, replied_at: at } = row;
    const reply = at === null ? null : isLate(at, answerBy) ? 'late' : 'in_time';
    return { id, sender, recipient, answerBy, reply };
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

  /** Whole messages this assignment sent or was sent, after `after`, one page at a time. */
  page(member: Member, after: number): RunMessages {
    const limit = CONTRACT_LIMITS.messagesPerPage;
    // One more than the page tells whether another one follows.
    const rows = this.visible(member, { after, limit: limit + 1 });
    return { messages: rows.slice(0, limit).map(record), more: rows.length > limit };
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

  private visible(
    { runId, id, group }: Member,
    { after, limit }: { after: number; limit: number } = { after: 0, limit: -1 },
  ): MessageRow[] {
    const team = group[0]?.id;
    if (!team) return [];
    return this.sql.all<MessageRow>(
      `SELECT id, seq, sender, recipient, topic, version, content, at, EXISTS (
         SELECT 1 FROM swarm_message AS later WHERE later.run_id = message.run_id AND later.team = message.team
           AND later.topic = message.topic AND later.version > message.version) AS replaced, (
         SELECT answer_by FROM swarm_question q WHERE q.run_id = message.run_id AND q.id = message.id) AS answer_by, (
         SELECT answer_by FROM swarm_question q WHERE q.run_id = message.run_id AND q.reply = message.id) AS reply_by
       FROM swarm_message AS message
       WHERE run_id = ? AND team = ? AND (recipient IS NULL OR recipient = ? OR sender = ?) AND seq > ?
       ORDER BY seq LIMIT ?`,
      runId,
      team,
      id,
      id,
      after,
      limit,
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
  private overLimit(
    { runId, id, group }: Member,
    to: string | null,
    readers: readonly string[],
    isQuestion: boolean,
  ): string | null {
    const { messagesPerSender, messagesToEveryone, messagesPerRecipient, questionsPerSender } = CONTRACT_LIMITS;
    const sent = this.sql.all<{ sender: string; recipient: string | null; asks: number }>(
      `SELECT sender, recipient, EXISTS (
         SELECT 1 FROM swarm_question q WHERE q.run_id = m.run_id AND q.id = m.id) AS asks
       FROM swarm_message AS m WHERE run_id = ? AND team = ?`,
      runId,
      group[0]?.id ?? '',
    );
    const own = sent.filter(({ sender }) => sender === id);
    if (own.length >= messagesPerSender) return `This task has sent its ${messagesPerSender} messages`;
    if (to === null && own.filter(({ recipient }) => recipient === null).length >= messagesToEveryone) {
      return `This task has sent its ${messagesToEveryone} messages to everyone`;
    }
    if (isQuestion && own.filter(({ asks }) => asks).length >= questionsPerSender) {
      return `This task has asked its ${questionsPerSender} questions`;
    }
    const full = readers.find((reader) => {
      const received = sent.filter((m) => m.sender !== reader && (m.recipient === null || m.recipient === reader));
      return received.length >= messagesPerRecipient;
    });
    return full === undefined ? null : `Task ${full} already has the ${messagesPerRecipient} messages it can get`;
  }
}

/** Whether something sent at this time came too late to be the answer. */
function isLate(at: number, answerBy: number): boolean {
  return at >= answerBy;
}

function contentOf({ content }: Pick<MessageRow, 'content'>): Content {
  return JSON.parse(content) as Content;
}

function record(row: MessageRow): RunMessage {
  const { kind, text, files = [], corrects = null } = contentOf(row);
  const { id, seq, at, sender: from, recipient: to, topic, version } = row;
  const replaced = row.replaced === 1;
  return { id, seq, at, from, to, kind, text, files: [...files], corrects, topic, version, replaced };
}

function shown({ group }: Member, row: MessageRow, isBrief: boolean): PeerMessage {
  const { kind, text, files = [], corrects = null, answers } = contentOf(row);
  const line = (text.split(LINE_END, 1)[0] ?? '').slice(0, SHORT_CHARS);
  return {
    id: row.id,
    seq: row.seq,
    from: row.sender,
    fromTitle: group.find(({ id }) => id === row.sender)?.title ?? row.sender,
    to: row.recipient,
    // Nobody waits for a late reply any more, so it is only something worth knowing.
    kind: row.reply_by !== null && isLate(row.at, row.reply_by) ? 'finding' : kind,
    text: isBrief ? line : text,
    isShort: isBrief && line !== text,
    files,
    corrects,
    topic: row.topic,
    version: row.version,
    isReplaced: row.replaced === 1,
    ...(answers !== undefined && { answers }),
    ...(row.answer_by !== null && { answerBy: row.answer_by }),
  };
}
