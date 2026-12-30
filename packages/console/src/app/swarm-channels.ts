import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import type { ConsoleClient, SwarmChannelData } from './api.js';
import { isContentGone, runTitle } from './swarm.js';
import { readRuns } from './swarm-feed.js';

export type Channel = NonNullable<SwarmChannelData['channels']>[number];
export type ChannelMessage = NonNullable<SwarmChannelData['messages']>[number];

/** A long-running peer may be older than the loaded pages of recent sessions. */
export async function readChannelPeers(client: ConsoleClient, pages: number, linked: string[]) {
  const listed = await readRuns(client, pages);
  if (!listed.ok || !listed.data.more) return listed;
  const missing = linked.filter((id) => !listed.data.runs.some((run) => run.runId === id));
  const older = await Promise.all(missing.map((runId) => client.get('GET /swarm/runs/{runId}', { runId })));
  for (const [index, answer] of older.entries()) {
    if (!answer.ok) return answer;
    if (answer.data.runId === missing[index]) listed.data.runs.push(answer.data);
  }
  return listed;
}

export function liveSession(run: SwarmRunView, now: number): boolean {
  return (
    run.channelEligible !== false &&
    run.privacy === 'standard' &&
    !run.finished &&
    !run.cancelRequested &&
    !run.pausedByOwner &&
    !run.stale &&
    run.state !== 'starting' &&
    run.state !== 'paused' &&
    run.deadlineAt > now &&
    !isContentGone(run, now)
  );
}

export function channelName(id: string, run: SwarmRunView, sessions: SwarmRunView[], now: number): string {
  if (id === 'owner') return 'You';
  if (id === 'client') return 'Connected app';
  if (id === run.runId) return 'This session';
  const peer = sessions.find((item) => item.runId === id);
  return peer ? runTitle(peer, now) : 'Other session';
}

export function channelRecipients(runIds: string[], run: SwarmRunView, sessions: SwarmRunView[], now: number) {
  const unknown: string[] = [];
  const recipients = runIds.filter((id) => {
    const peer = id === run.runId ? run : sessions.find((s) => s.runId === id);
    if (!peer || peer.stale) unknown.push(id);
    return peer && liveSession(peer, now);
  });
  return { recipients, unknown };
}

/** Seeing a conversation as its owner does not make the owner the addressee. */
export function canReply(recipients: readonly string[], message: ChannelMessage): boolean {
  return (
    message.replyAllowed !== false &&
    message.kind !== 'reply' &&
    message.from !== 'owner' &&
    (message.to === null || message.to === 'owner') &&
    (message.from === 'client' || recipients.includes(message.from))
  );
}

/** Never turn a draft for a departed recipient into a broadcast. Replies follow the original sender. */
export function channelDelivery(
  recipients: readonly string[],
  to: string,
  reply: ChannelMessage | null,
  canBroadcast: boolean,
) {
  if (reply) return canReply(recipients, reply) ? { kind: 'reply', replyTo: reply.id } : null;
  if (to === 'all') return canBroadcast && recipients.length ? { kind: 'finding' } : null;
  return recipients.includes(to) ? { kind: 'finding', to } : null;
}
