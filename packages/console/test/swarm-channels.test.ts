import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { type ChannelMessage, channelDelivery, channelName, liveSession } from '../src/app/swarm-channels.js';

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
