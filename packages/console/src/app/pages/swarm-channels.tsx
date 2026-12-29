import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { SwarmChannelData } from '../api.js';
import { ChangeOutcome, FailureNotice } from '../components.js';
import { failureOf, useChange, useConsole, useResource } from '../state.js';
import { runTitle, titleOf } from '../swarm.js';
import {
  type Channel,
  canReply,
  channelDelivery,
  channelName,
  channelRecipients,
  liveSession,
  readChannelPeers,
} from '../swarm-channels.js';
import { Ago } from './swarm-parts.js';

const endpoint = 'POST /swarm/channels';
interface Props {
  run: SwarmRunView;
  now: number;
}

type Change = (label: string, body: { action: 'create' | 'link' | 'send'; [key: string]: unknown }) => Promise<boolean>;

function ChannelThread({
  channel,
  run,
  now,
  sessions,
  update,
  busy,
  suspended,
  refresh,
}: Props & {
  channel: Channel;
  sessions: SwarmRunView[];
  update: Change;
  busy: boolean;
  suspended: boolean;
  refresh: number;
}) {
  const { client } = useConsole();
  const { channelId, latest, runIds } = channel;
  const members = [...runIds].sort().join(',');
  const [end, setEnd] = useState<number | null>(null);
  const after = Math.max(0, (end ?? latest) - 100);
  const page = useResource(
    suspended ? null : () => client.post(endpoint, {}, { action: 'read', runId: run.runId, channelId, after }),
    [after, latest, members, refresh, suspended],
    // Reply permission can change on pause, resume or rejoin without a new message.
    30_000,
  );
  const messages = page.result?.ok ? (page.result.data.messages ?? []).filter((m) => end === null || m.seq <= end) : [];
  const answered = new Set(messages.filter((m) => m.from === 'owner').map((m) => m.replyTo));
  const [draft, setDraft] = useState('');
  const [to, setTo] = useState('');
  const [replyId, setReplyId] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  const name = (id: string) => channelName(id, run, sessions, now);
  const active = liveSession(run, now);
  const { recipients, unknown } = channelRecipients(runIds, run, sessions, now);
  const canBroadcast = recipients.length === runIds.length;
  const reply = messages.find((m) => m.id === replyId);
  const route =
    replyId && (!reply || answered.has(replyId)) ? null : channelDelivery(recipients, to, reply ?? null, canBroadcast);
  // A direct message can survive unrelated joins. A broadcast needs consent for the new audience.
  useLayoutEffect(() => {
    setTo((previous) => (runIds.includes(previous) ? previous : ''));
  }, [members]);
  const send = async () => {
    const text = draft.trim();
    if (!text || !route || !active || busy) return;
    if (await update('Message sent.', { action: 'send', channelId, runId: run.runId, text, ...route })) {
      setDraft('');
      setReplyId('');
      setEnd(null);
      follows.current = true;
    }
  };
  useLayoutEffect(() => {
    if (log.current && follows.current && end === null) log.current.scrollTop = log.current.scrollHeight;
  }, [page.result, end]);
  if (suspended) return null;
  return (
    <>
      <details>
        <summary>Linked sessions ({runIds.length})</summary>
        {runIds.map((id) => (
          <div key={id} class="panel-head">
            <span>
              {name(id)}
              {!recipients.includes(id) && <small> · {unknown.includes(id) ? 'Status unknown' : 'Unavailable'}</small>}
            </span>
            <button
              type="button"
              disabled={busy}
              aria-label={`Unlink ${name(id)}`}
              onClick={() => update('Session unlinked.', { action: 'link', channelId, runId: id, unlink: true })}
            >
              Unlink
            </button>
          </div>
        ))}
      </details>
      {page.result && !page.result.ok ? (
        <FailureNotice failure={page.result} onRetry={page.reload} />
      ) : (
        <>
          {latest > 100 && (
            <div class="actions">
              <button type="button" disabled={!after} onClick={() => setEnd(after)}>
                Earlier messages
              </button>
              <button
                type="button"
                disabled={end === null}
                onClick={() => setEnd(end && end + 100 < latest ? end + 100 : null)}
              >
                Newer messages
              </button>
            </div>
          )}
          <div
            class="swarm-messages"
            role="log"
            aria-label="Channel history"
            ref={log}
            onScroll={({ currentTarget: el }) => {
              follows.current = el.scrollHeight - el.scrollTop - el.clientHeight < 52;
            }}
          >
            {!messages.length && <p class="meta">{page.loading ? 'Loading messages…' : 'No messages yet.'}</p>}
            {messages.map((m) => {
              const original = messages.find((other) => other.id === m.replyTo);
              return (
                <article key={m.id} class={m.from === 'owner' ? 'swarm-person' : ''}>
                  <header>
                    <strong>
                      {m.from !== 'owner' && m.from !== 'client' && 'Agent · '}
                      {name(m.from)}
                    </strong>
                    <small>to {m.to ? name(m.to) : 'all linked sessions'}</small>
                    <Ago value={m.at} now={now} />
                  </header>
                  {m.replyTo && (
                    <small>{original ? `Reply to “${titleOf(original.text)}”` : 'Reply to an earlier message'}</small>
                  )}
                  {m.kind === 'question' && <small>Question</small>}
                  <p dir="auto">{m.text}</p>
                  {active && !answered.has(m.id) && canReply(recipients, m) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setTo('');
                        setReplyId(m.id);
                        input.current?.focus();
                      }}
                    >
                      Reply
                    </button>
                  )}
                </article>
              );
            })}
          </div>
          {active ? (
            <form
              class="swarm-compose"
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              {replyId ? (
                <div class="panel-head">
                  <small>
                    {reply && route
                      ? `Reply to ${name(reply.from)} · ${titleOf(reply.text)}`
                      : page.loading
                        ? 'Checking reply…'
                        : 'Reply unavailable. Cancel to choose a recipient.'}
                  </small>
                  <button type="button" disabled={busy} onClick={() => setReplyId('')}>
                    Cancel reply
                  </button>
                </div>
              ) : (
                <label class="field">
                  Send to
                  <select
                    value={to === 'all' || recipients.includes(to) ? to : ''}
                    disabled={busy}
                    onChange={(event) => setTo(event.currentTarget.value)}
                  >
                    <option value="">Choose a recipient</option>
                    <option value="all" disabled={!canBroadcast}>
                      All linked sessions
                    </option>
                    {recipients.map((id) => (
                      <option key={id} value={id}>
                        {name(id)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <textarea
                rows={2}
                aria-label="Channel message"
                ref={input}
                maxLength={2000}
                placeholder="Share an update…"
                disabled={busy}
                value={draft}
                onInput={(event) => setDraft(event.currentTarget.value)}
              />
              <div class="panel-head">
                <small>
                  {canBroadcast
                    ? 'Sent as you. Keep secrets out of messages.'
                    : 'All linked sessions must be active to send to everyone.'}
                </small>
                <button type="submit" class="primary" disabled={busy || !route || !draft.trim()}>
                  Send message
                </button>
              </div>
            </form>
          ) : (
            <p class="meta">Channel history is read-only for this session.</p>
          )}
        </>
      )}
    </>
  );
}

export function SessionChannels({ run, now }: Props) {
  const { client } = useConsole();
  const { runId } = run;
  const list = useResource(() => client.post(endpoint, {}, { action: 'read', runId }), [runId], 30_000);
  const change = useChange<SwarmChannelData>();
  const pending = useRef<{ key: string; id: string } | null>(null);
  const [selection, setSelection] = useState('');
  const [name, setName] = useState('Shared updates');
  const [peer, setPeer] = useState('');
  const [pages, setPages] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const failure = failureOf(list.result);
  // Keep the keyed thread mounted, but hide it, across temporary failures. Drop it on loss of access.
  const suspended = failure?.kind === 'offline' || failure?.kind === 'rate_limited' || (failure?.status ?? 0) >= 500;
  const channels = list.result?.ok || suspended ? (list.last?.data.channels ?? []) : [];
  const active = liveSession(run, now);
  const channel =
    selection === 'new' && active ? undefined : (channels.find((c) => c.channelId === selection) ?? channels[0]);
  const linked = channel?.runIds.filter((id) => id !== runId).sort() ?? [];
  const peers = useResource(
    list.result?.ok ? () => readChannelPeers(client, pages, linked) : null,
    [pages, linked.join(','), list.result?.ok],
    30_000,
  );
  const sessions = peers.result?.ok ? peers.result.data.runs : [];
  const more = peers.result?.ok && peers.result.data.more;
  const stale = sessions.some((s) => s.stale);
  const choices = sessions.filter(
    (s) => s.runId !== runId && !channel?.runIds.includes(s.runId) && liveSession(s, now),
  );
  const validPeer = choices.some((s) => s.runId === peer);
  const busy = change.busy !== null;
  const update: Change = async (label, body) => {
    // Retain one id for a manual retry after a lost answer, scoped to the exact destination and text.
    const key = JSON.stringify(body);
    if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() };
    const request = body.action === 'link' ? body : { ...body, requestId: pending.current.id };
    const result = await change.run(label, () => client.post(endpoint, {}, request));
    if (!result?.ok) return false;
    pending.current = null;
    if (body.action === 'create') setSelection(result.data.channels?.[0]?.channelId ?? '');
    setPeer('');
    list.reload();
    return true;
  };
  return (
    <section class="swarm-channels" aria-label="Session channels">
      <div class="panel-head">
        <p class="meta">
          Link hosted sessions without connected tools. Agents share messages only. Files and conversations stay
          separate.
        </p>
        <button
          type="button"
          disabled={busy || list.loading}
          onClick={() => {
            peers.reload();
            list.reload();
            setRefresh((version) => version + 1);
          }}
        >
          Refresh channels
        </button>
      </div>
      {change.last && <ChangeOutcome {...change.last} success={() => change.last?.label} />}
      {!list.result ? (
        <p role="status">Loading channels…</p>
      ) : !list.result.ok ? (
        <FailureNotice failure={list.result} onRetry={list.reload} />
      ) : (
        <>
          {channels.length > 0 && (
            <label class="field">
              Channel
              <select
                value={channel?.channelId ?? 'new'}
                disabled={busy}
                onChange={(event) => {
                  setSelection(event.currentTarget.value);
                  setPeer('');
                  change.clear();
                }}
              >
                {channels.map((c) => (
                  <option key={c.channelId} value={c.channelId}>
                    {c.name}
                  </option>
                ))}
                {active && <option value="new">Create a new channel</option>}
              </select>
            </label>
          )}
          {!peers.result ? (
            <p role="status">Checking sessions…</p>
          ) : !peers.result.ok ? (
            <FailureNotice failure={peers.result} onRetry={peers.reload} />
          ) : stale ? (
            <p role="status">Some sessions could not be checked. Refresh channels to try again.</p>
          ) : null}
          {active && more && (
            <button type="button" disabled={busy || peers.loading} onClick={() => setPages(pages + 1)}>
              Show older sessions
            </button>
          )}
          {active && choices.length > 0 && (!channel || channel.runIds.length < 8) ? (
            <form
              class="actions"
              onSubmit={(event) => {
                event.preventDefault();
                if (busy || !validPeer || (!channel && !name.trim())) return;
                if (channel)
                  void update('Session linked.', { action: 'link', channelId: channel.channelId, runId: peer });
                else void update('Sessions linked.', { action: 'create', name: name.trim(), runIds: [runId, peer] });
              }}
            >
              {!channel && (
                <label class="field">
                  Channel name
                  <input
                    required
                    maxLength={80}
                    value={name}
                    disabled={busy}
                    onInput={(event) => setName(event.currentTarget.value)}
                  />
                </label>
              )}
              <label class="field field-wide">
                Session to link
                <select
                  value={validPeer ? peer : ''}
                  required
                  disabled={busy}
                  onChange={(event) => setPeer(event.currentTarget.value)}
                >
                  <option value="">Choose an active session</option>
                  {choices.map((s) => (
                    <option key={s.runId} value={s.runId}>
                      {runTitle(s, now)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="submit"
                class={channel ? '' : 'primary'}
                disabled={busy || !validPeer || (!channel && !name.trim())}
              >
                {channel ? 'Add session' : 'Link sessions'}
              </button>
            </form>
          ) : (
            !channel &&
            (!active || (peers.result?.ok && !stale && !more)) && (
              <p class="meta">
                {active ? 'Start another standard session to link it here.' : 'No channels for this session.'}
              </p>
            )
          )}
        </>
      )}
      {channel && (
        <ChannelThread
          key={channel.channelId}
          channel={channel}
          run={run}
          now={now}
          sessions={sessions}
          busy={busy}
          update={update}
          suspended={suspended}
          refresh={refresh}
        />
      )}
    </section>
  );
}
