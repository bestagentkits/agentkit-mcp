import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { createClient } from '../src/app/api.js';
import {
  type ChannelMessage,
  canReply,
  channelDelivery,
  channelName,
  channelRecipients,
  liveSession,
  readChannelPeers,
} from '../src/app/swarm-channels.js';
import { RUNS_PAGE } from '../src/app/swarm-feed.js';

const now = 1234;
const run = {
  runId: 'first',
  state: 'active',
  content: { state: 'working' },
  privacy: 'standard',
  deadlineAt: now + 1000,
  goal: 'Review the design',
} as SwarmRunView;

describe('session channels', () => {
  it('only offers current standard sessions', () => {
    expect(liveSession(run, now)).toBe(true);
    for (const change of [
      { privacy: 'private' },
      { channelEligible: false },
      { finished: true },
      { cancelRequested: true },
      { stale: true },
      { state: 'starting' },
      { state: 'paused' },
      { pausedByOwner: true },
      { content: { state: 'deleted' } },
      { deadlineAt: now },
    ]) {
      expect(liveSession({ ...run, ...change } as SwarmRunView, now)).toBe(false);
    }
  });

  it('labels authors separately and never shows a deleted goal', () => {
    const peer = { ...run, runId: 'other', goal: 'API review' };
    const label = (author: string) => channelName(author, run, [peer], now);
    expect(label('owner')).toBe('You');
    expect(label('client')).toBe('Connected app');
    expect(label('first')).toBe('This session');
    expect(label('other')).toBe('API review');
    expect(label('unavailable')).toBe('Other session');
    expect(channelName('other', run, [{ ...peer, content: { ...peer.content, state: 'deleted' } }], now)).not.toContain(
      'API review',
    );
  });

  it('checks linked sessions outside the newest page and lets the owner load older choices', async () => {
    const recent = Array.from({ length: RUNS_PAGE }, (_, i) => ({ runId: `done-${i}`, finished: true }));
    const peer = { ...run, runId: 'older' };
    const client = createClient({
      fetch: async (path) => {
        const url = new URL(path, 'https://console.test');
        if (url.pathname.endsWith('/runs/older')) return Response.json(peer);
        return Response.json({ runs: url.searchParams.has('offset') ? [peer] : recent });
      },
    });
    for (const pages of [1, 2]) {
      const peers = await readChannelPeers(client, pages, pages === 1 ? ['older'] : []);
      expect(peers.ok && peers.data.more).toBe(pages === 1);
      expect(peers.ok && peers.data.runs.filter((s) => liveSession(s, now))).toEqual([peer]);
    }
  });

  it('distinguishes an unchecked peer from a session known to have ended', async () => {
    const client = createClient({ fetch: async () => new Response(null, { status: 503 }) });
    expect(await readChannelPeers(client, 1, ['other'])).toMatchObject({ ok: false, status: 503 });
    const peers = [
      { ...run, runId: 'stale', stale: true },
      { ...run, runId: 'done', finished: true },
    ];
    expect(channelRecipients(['first', 'missing', 'stale', 'done'], run, peers, now)).toEqual({
      recipients: ['first'],
      unknown: ['missing', 'stale'],
    });
  });

  it('withdraws a reply when the gateway reports a disconnected app or an earlier answer', () => {
    for (const from of ['client', 'other']) {
      const reply = { id: 'm1', from, to: null, kind: 'question' } as ChannelMessage;
      const both = ['first', 'other'];
      expect(canReply(both, { ...reply, replyAllowed: true })).toBe(true);
      expect(canReply(both, { ...reply, replyAllowed: false })).toBe(false);
      expect(channelDelivery(both, 'all', { ...reply, replyAllowed: false }, true)).toBeNull();
    }
  });

  it('requires explicit broadcast and never redirects a lost recipient or a reply', () => {
    const reply = { id: 'm1', from: 'other', to: null, kind: 'question' } as ChannelMessage;
    const both = ['first', 'other'];
    expect(channelDelivery(both, '', null, true)).toBeNull();
    expect(channelDelivery(both, 'all', null, true)).toEqual({ kind: 'finding' });
    expect(channelDelivery(both, 'all', null, false)).toBeNull();
    expect(channelDelivery(both, 'all', { ...reply, kind: 'reply' }, true)).toBeNull();
    expect(channelDelivery(both, 'all', { ...reply, to: 'first' }, true)).toBeNull();
    expect(channelDelivery(both, 'all', { ...reply, from: 'owner' }, true)).toBeNull();
    expect(channelDelivery(both, 'all', { ...reply, to: 'owner' }, true)).toEqual({ kind: 'reply', replyTo: 'm1' });
    expect(channelDelivery(both, 'other', null, true)).toEqual({ kind: 'finding', to: 'other' });
    expect(channelDelivery(both, 'all', reply, true)).toEqual({ kind: 'reply', replyTo: 'm1' });
    expect(channelDelivery(['first'], 'other', null, true)).toBeNull();
    expect(channelDelivery(['first'], 'all', reply, true)).toBeNull();
  });
});
