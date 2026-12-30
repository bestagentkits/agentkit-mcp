import {
  holdsSecret,
  type SwarmChannelData,
  type SwarmChannelMessage,
  type SwarmChannelResult,
} from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { sha256Hex } from '../artifacts/artifact-service.js';
import { holdsObviousSecret } from '../audit/audit.js';
import { batchRows, ensureSchema, type SqlDatabase, type SqlValue } from '../store/sql.js';
import { fail, notFound, type SwarmResult } from './failure.js';
import { LIVE_STANDARD_RUN, type RunFilter } from './store.js';
import { RunId } from './terms.js';

const channelId = z.string().regex(/^sch_[0-9a-f]{32}$/);
const requestId = z.string().trim().min(1).max(256);
const after = z.number().int().nonnegative().optional();
const replyTo = z
  .string()
  .regex(/^scm_[0-9a-f]{32}$/)
  .optional();
const member = { channelId, runId: RunId };
export const CreateChannel = z.strictObject({
  action: z.literal('create'),
  name: z.string().trim().min(1).max(80),
  runIds: z.array(RunId).min(2).max(8),
  requestId,
});
export const LinkChannel = z.strictObject({ action: z.literal('link'), ...member, unlink: z.boolean().optional() });
export const ReadChannel = z.strictObject({
  action: z.literal('read'),
  runId: RunId,
  channelId: channelId.optional(),
  after,
});
export const SendChannel = z.strictObject({
  action: z.literal('send'),
  ...member,
  requestId,
  kind: z.enum(['finding', 'question', 'reply']).optional(),
  to: RunId.optional(),
  text: z.string().trim().min(1).max(2000),
  replyTo,
});
export const WaitChannel = z.strictObject({
  action: z.literal('wait'),
  ...member,
  after,
  replyTo,
  timeoutMs: z.number().int().min(0).max(10000).optional(),
});
export const ChannelBody = z.discriminatedUnion('action', [
  CreateChannel,
  LinkChannel,
  ReadChannel,
  SendChannel,
  WaitChannel,
]);
export type ChannelInput = z.infer<typeof ChannelBody>;

// A generation per membership keeps a late join or a rejoin from replaying old messages.
// A null generation is a tombstone. Purging any participant also removes the shared history.
type Members = Record<string, string | null>;
type Row = { id: string; members: string; name: string; initial: string; latest: number };
type Answer = SwarmResult<SwarmChannelData>;
const digest = (...parts: unknown[]) => sha256Hex(new TextEncoder().encode(JSON.stringify(parts)));
const success = (value: SwarmChannelData): Answer => ({ ok: true, value });
const missing = () => notFound('accessible channel or session');
const invalid = (message: string) => fail('invalid_request', message);
const conflict = () => fail('idempotency_conflict', 'Use a new requestId for different content');
const participantIds = (members: Members) => Object.keys(members).filter((id) => members[id]);
const describe = (row: Row) => ({
  channelId: row.id,
  name: row.name,
  runIds: participantIds(JSON.parse(row.members)),
  latest: row.latest,
});
const secret = (text: string) => holdsSecret(text) || holdsObviousSecret(text);
const RuntimeInput = z.union([
  ReadChannel.omit({ runId: true }),
  // The runtime owns the deadline and checks its lease between polls. Reuse the incoming
  // message query so a page of unrelated traffic cannot hide a reply from a single poll.
  WaitChannel.omit({ runId: true, timeoutMs: true })
    .extend({ action: z.literal('read'), incoming: z.literal(true) })
    .transform(({ incoming: _, ...poll }) => ({ ...poll, action: 'wait' as const, timeoutMs: 0 })),
  SendChannel.omit({ runId: true }),
]);

// ?1 = owner, ?2 = array of required run IDs, ?3 = clock, ?4 and ?5 = optional client and grant.
// A single predicate gates writes, including the recipients. Pause/revocation racing an earlier
// read of membership cannot turn into a send. This also excludes dedicated and private runtimes.
const active = `(SELECT COUNT(*) FROM swarm_runs WHERE ${LIVE_STANDARD_RUN}
  AND id IN (SELECT value FROM json_each(?2)) AND (?4 IS NULL OR (client_id=?4 AND grant_id=?5)))
  = json_array_length(?2)`;
const retained = `NOT EXISTS (
  SELECT 1 FROM json_each(c.members) j LEFT JOIN swarm_runs r ON r.id=j.key AND r.owner=c.owner
  WHERE r.id IS NULL OR r.content_state NOT IN ('open','kept') OR r.content_until <= ?3
    OR (?4 IS NOT NULL AND (r.client_id<>?4 OR r.grant_id<>?5 OR r.withheld<>0)))`;
const fields =
  'm.id,m.seq,m.sender AS "from",m.recipient AS "to",m.kind,m.body AS text,m.reply_to AS replyTo,m.sent_at AS at';
const privateAudience = `json_extract(m.audience,'$.' || ?7) = json_extract(c.members,'$.' || ?7)`;
const source = `swarm_channel_messages m JOIN swarm_channels c ON c.owner=m.owner AND c.id=m.channel_id`;
// A membership change by the owner disconnects the app. A rejoined session is a new
// recipient even if it has the same run ID. Neither may receive replies to the old inbox.
const appInbox = `c.creator IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM json_each(c.members) j JOIN swarm_runs r ON r.id=j.key AND r.owner=c.owner WHERE r.withheld<>0)`;
const originalInbox = `CASE m.sender
  WHEN 'owner' THEN 1
  WHEN 'client' THEN (${appInbox})
  ELSE json_extract(m.audience,'$.' || m.sender) = json_extract(c.members,'$.' || m.sender)
  END`;
const canReply = `m.kind<>'reply' AND m.sender<>?13 AND (m.recipient IS NULL OR m.recipient=?13)
  AND (${originalInbox})
  AND (m.sender IN ('owner','client') OR EXISTS (SELECT 1 FROM swarm_runs WHERE id=m.sender AND ${LIVE_STANDARD_RUN}))
  AND NOT EXISTS (SELECT 1 FROM swarm_channel_messages answer
    WHERE answer.owner=m.owner AND answer.channel_id=m.channel_id AND answer.reply_to=m.id AND answer.sender=?13)`;

/** Public callers act as themselves. Only the private Worker binding can supply a runtime identity. */
export async function channelOperation(
  db: SqlDatabase,
  filter: RunFilter,
  input: ChannelInput,
  now: () => number,
  runtime = false,
): Promise<Answer> {
  const { owner, client } = filter;
  const grant = client?.grantId ?? '';
  const creator = client ? await digest(client.clientId, grant) : null;
  const sender = runtime && 'runId' in input ? input.runId : client ? 'client' : 'owner';
  const params = (ids: string[]): SqlValue[] => [
    owner,
    JSON.stringify(ids),
    now(),
    client?.clientId ?? null,
    grant,
    creator,
  ];
  const scope = `c.owner=?1 AND (?6 IS NULL OR c.creator=?6) AND ${retained}`;
  const current = `${scope} AND ${active} AND json_extract(c.members,'$.' || ?7) IS NOT NULL`;
  const visible = runtime ? privateAudience : '1';
  const latest = `COALESCE((SELECT MAX(m.seq) FROM swarm_channel_messages m
      WHERE m.owner=c.owner AND m.channel_id=c.id AND ${visible}),0)`;
  const find = async (id: string, ids: string[]) =>
    db
      .prepare(
        `SELECT c.*,COALESCE((SELECT MAX(seq) FROM swarm_channel_messages WHERE owner=c.owner AND channel_id=c.id),0) AS latest FROM swarm_channels c WHERE ${scope} AND ${active} AND c.id=?7`,
      )
      .bind(...params(ids), id)
      .first<Row>();

  if (input.action === 'create') {
    const ids = [...new Set(input.runIds)].sort();
    if (ids.length !== input.runIds.length || secret(input.name))
      return invalid('Use distinct sessions and a name without credentials');
    const id = `sch_${(await digest(owner, creator, input.requestId)).slice(0, 32)}`;
    const initial = await digest(input.name, ids);
    const members = Object.fromEntries(ids.map((run) => [run, crypto.randomUUID()]));
    await db
      .prepare(`INSERT INTO swarm_channels (owner,id,name,members,creator,initial,created_at)
      SELECT ?1,?7,?8,?9,?6,?10,?3 WHERE ${active}
      AND (SELECT COUNT(*) FROM swarm_channels WHERE owner=?1) < 100
      ON CONFLICT DO NOTHING`)
      .bind(...params(ids), id, input.name, JSON.stringify(members), initial)
      .run();
    const row = await find(id, ids);
    if (!row) {
      // Never report another grant's runs or a revoked channel via a capacity error.
      const full = await db
        .prepare(`SELECT 1 FROM swarm_channels WHERE owner=?1 AND ${active}
        AND NOT EXISTS (SELECT 1 FROM swarm_channels WHERE owner=?1 AND id=?6) LIMIT 1 OFFSET 99`)
        .bind(...params(ids).slice(0, 5), id)
        .first();
      return full
        ? fail('limit_reached', 'This account already has 100 channels. Use an existing channel.')
        : missing();
    }
    return row.initial === initial ? success({ channels: [describe(row)] }) : conflict();
  }

  const { runId } = input;
  if (input.action === 'link') {
    const row = await find(input.channelId, input.unlink ? [] : [runId]);
    if (!row) return missing();
    const members: Members = JSON.parse(row.members);
    if (input.unlink && !(runId in members)) return missing();
    if (Boolean(members[runId]) === !input.unlink) return success({ channels: [describe(row)] });
    if (
      !input.unlink &&
      (participantIds(members).length >= 8 || (!(runId in members) && Object.keys(members).length >= 32))
    )
      return fail('limit_reached', 'This channel is full. Start another channel.');
    members[runId] = input.unlink ? null : crypto.randomUUID();
    const next = JSON.stringify(members);
    // A Console membership change takes control from the originating client. It cannot re-add a
    // session removed by the owner, or gain access to a run of a different grant.
    const change = await db
      .prepare(`UPDATE swarm_channels AS c SET members=?9, creator=?6
      WHERE ${scope} AND ${active} AND c.id=?7 AND c.members=?8`)
      .bind(...params(input.unlink ? [] : participantIds(members)), row.id, row.members, next)
      .run();
    if (!change.meta.changes)
      return fail('state_conflict', 'Membership or session state changed. Refresh the channel.');
    return success({ channels: [describe({ ...row, members: next })] });
  }

  if (input.action === 'read' || input.action === 'wait') {
    // A person can inspect retained history. The runtime must always be live.
    const ids = runtime || input.action === 'wait' ? [runId] : [];
    if (!input.channelId) {
      const { results } = await db
        .prepare(`SELECT c.id,c.name,c.members,${latest} AS latest
        FROM swarm_channels c WHERE ${current} ORDER BY c.created_at,c.id`)
        .bind(...params(ids), runId)
        .all<Row>();
      return success({ channels: results.map(describe) });
    }
    const wait = input.action === 'wait';
    const until = Date.now() + (wait ? (input.timeoutMs ?? 5000) : 0);
    for (;;) {
      // Membership and content are read in the same snapshot, even on an empty poll.
      const args = [...params(ids), runId, input.channelId];
      const [access, page] = await db.batch([
        db.prepare(`SELECT c.id FROM swarm_channels c WHERE ${current} AND c.id=?8`).bind(...args),
        db
          .prepare(`SELECT ${fields}, CASE WHEN ${canReply} THEN 1 ELSE 0 END AS replyAllowed
          FROM ${source} WHERE ${current} AND c.id=?8 AND ${visible} AND m.seq>?9
          AND (?10 IS NULL OR m.reply_to=?10) AND (?11 IS NULL OR m.sender<>?11)
          ORDER BY m.seq LIMIT ?12`)
          .bind(
            ...args,
            input.after ?? 0,
            wait ? (input.replyTo ?? null) : null,
            wait ? sender : null,
            runtime ? 5 : 100,
            sender,
          ),
      ]);
      if (!batchRows(access).length) return missing();
      const messages = batchRows<Omit<SwarmChannelMessage, 'replyAllowed'> & { replyAllowed: number }>(page).map(
        ({ replyAllowed, ...message }) => ({ ...message, replyAllowed: Boolean(replyAllowed) }),
      );
      if (!wait || messages.length) return success({ messages });
      const ms = until - Date.now();
      if (ms <= 0) return success({ messages: [], timedOut: true });
      await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 750)));
    }
  }

  const kind = input.kind ?? (input.replyTo ? 'reply' : 'finding');
  if (secret(input.text)) return invalid('Remove credentials from the message');
  if ((kind === 'reply') !== Boolean(input.replyTo))
    return invalid('Use replyTo only with a reply, and include it then');
  const row = await find(input.channelId, [runId]);
  if (!row) return missing();
  const members: Members = JSON.parse(row.members);
  if (!members[runId]) return missing();
  let to = input.to ?? null;
  let reachable = true;
  if (input.replyTo) {
    const previous = await db
      .prepare(`SELECT m.sender,m.kind,(${originalInbox}) AS reachable FROM ${source}
      WHERE ${current} AND ${visible} AND c.id=?8 AND m.id=?9 AND (m.recipient IS NULL OR m.recipient=?10)`)
      .bind(...params([runId]), runId, row.id, input.replyTo, sender)
      .first<{ sender: string; kind: string; reachable: number | null }>();
    if (!previous || previous.sender === sender || previous.kind === 'reply' || (to && to !== previous.sender))
      return missing();
    to = previous.sender;
    reachable = Boolean(previous.reachable);
  }
  const id = `scm_${(await digest(owner, row.id, sender, input.requestId)).slice(0, 32)}`;
  // A lost receipt can be replayed by the original sender even after the recipient left.
  // Check the sender's current membership and generation before returning a receipt.
  const receipt = async (otherwise: Answer): Promise<Answer> => {
    const prior = await db
      .prepare(`SELECT ${fields} FROM ${source} WHERE ${current} AND ${visible} AND c.id=?8 AND m.id=?9`)
      .bind(...params([runId]), runId, row.id, id)
      .first<SwarmChannelMessage>();
    if (!prior) return otherwise;
    return prior.text === input.text &&
      prior.to === to &&
      prior.kind === kind &&
      prior.replyTo === (input.replyTo ?? null)
      ? success({ messageId: id })
      : conflict();
  };
  const targets = to ? [to] : participantIds(members).filter((id) => id !== sender);
  if (!targets.length || targets.includes(sender)) return receipt(invalid('Choose another linked session'));
  const recipients = targets.filter((id) => id !== 'owner' && id !== 'client');
  if (!reachable || recipients.some((id) => !members[id])) return receipt(missing());
  const ids = [...new Set([runId, ...recipients])];
  const audience = Object.fromEntries([...recipients, ...(runtime ? [runId] : [])].map((id) => [id, members[id]]));
  const result = await db
    .prepare(`INSERT INTO swarm_channel_messages
    (owner,channel_id,seq,id,sender,recipient,kind,body,reply_to,sent_at,audience)
    SELECT ?1, c.id, (SELECT COALESCE(MAX(seq),0)+1 FROM swarm_channel_messages WHERE owner=?1 AND channel_id=c.id),
      ?9,?10,?11,?12,?13,?14,?3,?15 FROM swarm_channels c
    WHERE ${scope} AND ${active} AND c.id=?7 AND c.members=?8
      AND (?11 IS NOT 'client' OR (${appInbox}))
      AND (SELECT COUNT(*) FROM swarm_channel_messages WHERE owner=?1 AND channel_id=?7 AND sender=?10)<20
      AND (?12<>'question' OR (SELECT COUNT(*) FROM swarm_channel_messages
        WHERE owner=?1 AND channel_id=?7 AND sender=?10 AND kind='question')<5)
      AND (?11 IS NOT NULL OR (SELECT COUNT(*) FROM swarm_channel_messages
        WHERE owner=?1 AND channel_id=?7 AND sender=?10 AND recipient IS NULL)<5)
    ON CONFLICT DO NOTHING`)
    .bind(
      ...params(ids),
      row.id,
      row.members,
      id,
      sender,
      to,
      kind,
      input.text,
      input.replyTo ?? null,
      JSON.stringify(audience),
    )
    .run();
  if (result.meta.changes) return success({ messageId: id });
  return receipt(
    fail('state_conflict', 'Check active recipients, existing replies and message limits before sending again'),
  );
}

/** No HTTP route exposes this function. Only the runtime binding can act as a session. */
export async function runtimeChannel(
  db: SqlDatabase,
  owner: string,
  runId: string,
  raw: unknown,
  now = Date.now,
): Promise<SwarmChannelResult> {
  const parsed = RuntimeInput.safeParse(raw);
  if (!parsed.success || !RunId.safeParse(runId).success || !owner) return invalid('Invalid channel request');
  await ensureSchema(db);
  const result = await channelOperation(db, { owner }, { ...parsed.data, runId }, now, true);
  if (!result.ok) return result;
  return { ok: true, ...result.value };
}
