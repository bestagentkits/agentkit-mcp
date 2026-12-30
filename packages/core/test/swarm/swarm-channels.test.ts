import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { runtimeChannel } from '../../src/swarm/channels.js';
import { createSwarmService } from '../../src/swarm/service.js';
import { agent, CONSOLE, code, createSwarmHarness, owner, task, value } from './swarm-harness.js';

async function running() {
  const h = await createSwarmHarness([{ do: 'hang' }]);
  const live = createSwarmService({
    db: h.db,
    now: () => h.clock.now,
    runtime: h.link.runtime,
    audit: sqlAuditSink(h.db),
    deciderClientId: CONSOLE,
    channelSlots: true,
  });
  const start = async (key: string) => {
    const result = value(await live.start(agent(), task(key), 'mcp'));
    if (result.status !== 'started') throw new Error('Expected admission');
    return result.run.runId;
  };
  const a = await start('one');
  const b = await start('two');
  await h.fake.settle();
  const ask = (id: string, raw: unknown) => runtimeChannel(h.db, agent().subject, id, raw, () => h.clock.now);
  const create = { action: 'create' as const, name: 'Testing', requestId: 'pair', runIds: [a, b] };
  const link = async () => {
    const channelId = value(await live.channel(owner(), create)).channels?.[0]?.channelId;
    if (!channelId) throw new Error('No channel');
    return channelId;
  };
  return { ...h, live, a, b, ask, create, linkChannel: link };
}

describe('Swarm Channels', () => {
  it('links two active singletons in place, sends exactly once, correlates a reply and leaves both dispatches alone', async () => {
    const h = await running();
    const { a, b, ask, live } = h;
    expect(h.fake.executor.dispatched).toHaveLength(2);
    expect(await ask(a, { action: 'read' })).toEqual({ ok: true, channels: [] });
    expect(value(await live.status(owner(), a)).channelEligible).toBe(true);
    expect(value(await live.status(agent(), a))).not.toHaveProperty('channelEligible');
    const channelId = await h.linkChannel();
    expect(await h.linkChannel()).toBe(channelId);
    expect(await ask(b, { action: 'read' })).toMatchObject({ channels: [{ channelId, latest: 0 }] });
    const question = { action: 'send', channelId, kind: 'question', requestId: 'q', to: b, text: 'Which version?' };
    const [first, replay] = await Promise.all([ask(a, question), ask(a, question)]);
    if (!first.ok || !first.messageId) throw new Error(JSON.stringify(first));
    expect(first).toEqual(replay);
    expect(await ask(a, { ...question, text: 'New?' })).toMatchObject({ error: { code: 'idempotency_conflict' } });
    const read = { action: 'read' as const, channelId };
    expect(await ask(b, read)).toMatchObject({
      messages: [{ id: first.messageId, from: a, to: b, seq: 1, kind: 'question' }],
    });
    const wait = { action: 'wait' as const, channelId, runId: a, replyTo: first.messageId, timeoutMs: 0 };
    expect(value(await live.channel(owner(), wait))).toEqual({ messages: [], timedOut: true });
    const reply = {
      action: 'send',
      channelId,
      requestId: 'r',
      kind: 'reply',
      text: 'Version two',
      replyTo: first.messageId,
    };
    expect(code(await live.channel(owner(), { ...reply, action: 'send', kind: 'reply', runId: a }))).toBe('not_found');
    expect(await ask(b, reply)).toMatchObject({ ok: true });
    expect(value(await live.channel(owner(), h.create)).channels?.[0]?.latest).toBe(2);
    expect(await ask(b, { ...reply, requestId: 'r2' })).toMatchObject({ ok: false });
    expect(await ask(a, { ...read, after: 1 })).toMatchObject({
      messages: [{ seq: 2, from: b, to: a, replyTo: first.messageId, text: reply.text }],
    });
    expect(value(await live.channel(owner(), wait)).messages).toHaveLength(1);
    expect(h.link.state.submitted.map((x) => x.runId)).toEqual([a, b]);
    expect(h.fake.executor.dispatched).toHaveLength(2);
    expect(h.fake.executor.steered).toHaveLength(0);
    expect(await h.rows('SELECT * FROM swarm_ledger WHERE kind = ?', 'hold')).toHaveLength(2);
    expect(JSON.stringify(await h.rows('SELECT * FROM audit_events'))).not.toContain(reply.text);
    expect(code(await live.start(agent(), task('third'), 'mcp'))).toBe('run_limit');
    expect(h.link.state.submitted[0]?.limits.maxAttempts).toBe(2);
  });

  it('denies foreign owners, grants, unknown peers, impersonation and automatic membership', async () => {
    const h = await running();
    const { a, b, ask, live, create } = h;
    const foreign = agent({ subject: 'another' });
    const other = agent({ grantId: 'another' });
    for (const caller of [foreign, other, agent({ clientId: 'else' })])
      expect(code(await live.channel(caller, create))).toBe('not_found');
    const channelId = await h.linkChannel();
    const read = { action: 'read' as const, channelId, runId: a };
    expect(code(await live.channel(agent(), read))).toBe('not_found');
    const external = value(await live.channel(agent(), create)).channels?.[0]?.channelId;
    if (!external) throw new Error('No external channel');
    expect(code(await live.channel(other, { ...read, channelId: external }))).toBe('not_found');
    expect(
      await runtimeChannel(h.db, foreign.subject, a, { action: 'read', channelId }, () => h.clock.now),
    ).toMatchObject({ ok: false });
    const mail = { action: 'send' as const, channelId, to: b, text: 'Markup is data', requestId: 'first' };
    expect(await ask(a, { ...mail, runId: b })).toMatchObject({ ok: false });
    expect(await ask(a, { ...mail, to: `swr_${'b'.repeat(32)}` })).toMatchObject({ ok: false });
    expect(await ask(a, { ...mail, text: `ghp_${'Z'.repeat(40)}` })).toMatchObject({ ok: false });
    expect(value(await live.channel(owner(), { ...mail, runId: a })).messageId).toBeTruthy();
    expect(await ask(b, { action: 'read', channelId })).toMatchObject({ messages: [{ from: 'owner' }] });
    expect(await ask(a, { action: 'read', channelId })).toMatchObject({ messages: [] });
    expect(await ask(a, { action: 'read' })).toMatchObject({ channels: [{ latest: 0 }, { latest: 0 }] });
  });
  it('revokes instantly, gives a fresh inbox on rejoin and deletes history at the first purge', async () => {
    const h = await running();
    const { a, b, ask, live } = h;
    const channelId = await h.linkChannel();
    const send = { action: 'send', channelId, text: 'Broadcast', requestId: 'x' };
    expect(await ask(a, send)).toMatchObject({ ok: true });
    const link = { action: 'link' as const, channelId, runId: b };
    value(await live.channel(owner(), { ...link, unlink: true }));
    expect(await ask(b, { action: 'read', channelId })).toMatchObject({ ok: false });
    expect(await ask(a, { ...send, to: b })).toMatchObject({ ok: false });
    value(await live.channel(owner(), link));
    expect(await ask(b, { action: 'read', channelId })).toMatchObject({ messages: [] });
    expect(await ask(a, { ...send, requestId: 'y' })).toMatchObject({ ok: true });
    expect(await ask(b, { action: 'read', channelId })).toMatchObject({ messages: [{ seq: 2, from: a }] });
    await h.db.prepare("UPDATE swarm_runs SET content_state='purging' WHERE id=?").bind(a).run();
    expect(await h.rows('SELECT id FROM swarm_channels')).toEqual([]);
    expect(await h.rows('SELECT id FROM swarm_channel_messages')).toEqual([]);
  });
  it.each([
    'owner_paused=1',
    "ending='cancel'",
    'withheld=1',
    "phase='ended'",
    'deadline_at=0',
    "cloud_id='private'",
    "connected_tools='sealed'",
    "request=json_set(request,'$.tools',json_array('isolated'))",
    "request=json_set(request,'$.privacy','private')",
  ])('closes live access on %s', async (change) => {
    const h = await running();
    const channelId = await h.linkChannel();
    await h.db.prepare(`UPDATE swarm_runs SET ${change} WHERE id=?`).bind(h.b).run();
    if (change.startsWith('cloud_id') || change.startsWith('connected_tools'))
      expect(value(await h.live.status(owner(), h.b)).channelEligible).toBe(false);
    expect(await h.ask(h.a, { action: 'send', channelId, to: h.b, text: 'hi', requestId: 'new' })).toMatchObject({
      ok: false,
    });
    expect(await h.ask(h.b, { action: 'read', channelId })).toMatchObject({ ok: false });
    expect(await h.rows('SELECT id FROM swarm_channel_messages')).toEqual([]);
  });
  it('filters incoming replies before the five-message runtime page limit', async () => {
    const h = await running();
    const channelId = await h.linkChannel();
    const ask = { action: 'send', channelId, kind: 'question', to: h.b, requestId: 'q', text: 'Which build?' };
    const sent = await h.ask(h.a, ask);
    if (!sent.ok || !sent.messageId) throw new Error('Expected question');
    for (let i = 0; i < 5; i++) {
      expect(
        await h.ask(h.b, { action: 'send', channelId, requestId: `m${i}`, text: 'Progress', to: h.a }),
      ).toMatchObject({ ok: true });
    }
    const reply = { action: 'send', channelId, requestId: 'r', replyTo: sent.messageId, text: 'Build seven' };
    expect(await h.ask(h.b, reply)).toMatchObject({ ok: true });
    const read = { action: 'read', channelId, incoming: true };
    expect(await h.ask(h.a, { ...read, replyTo: sent.messageId })).toMatchObject({
      messages: [{ seq: 7, text: reply.text }],
    });
    expect(await h.ask(h.b, read)).toMatchObject({ messages: [{ id: sent.messageId, replyAllowed: false }] });
    expect(await h.ask(h.a, { ...read, after: 7 })).toMatchObject({ messages: [] });
  });

  it('keeps app history but refuses new replies after the owner withdraws app access', async () => {
    const h = await running();
    const channelId = value(await h.live.channel(agent(), h.create)).channels?.[0]?.channelId;
    if (!channelId) throw new Error('Expected channel');
    const send = { action: 'send' as const, channelId, runId: h.a, text: 'Notes?', requestId: 'question' };
    const { messageId } = value(await h.live.channel(agent(), send));
    const reply = { ...send, replyTo: messageId, text: 'No changes', requestId: 'reply' };
    const read = { action: 'read' as const, runId: h.a, channelId };
    expect(value(await h.live.channel(owner(), read)).messages).toMatchObject([{ replyAllowed: true }]);
    value(await h.live.channel(owner(), { action: 'link', runId: h.b, channelId, unlink: true }));
    expect(code(await h.live.channel(agent(), read))).toBe('not_found');
    expect(code(await h.live.channel(owner(), reply))).toBe('not_found');
    const { runId: _, ...runtimeReply } = reply;
    expect(await h.ask(h.a, runtimeReply)).toMatchObject({ ok: false });
    expect(value(await h.live.channel(owner(), read)).messages).toMatchObject([{ replyAllowed: false }]);
  });

  it('rejects stale replies to a rejoined sender, without losing legitimate retry receipts', async () => {
    const h = await running();
    const channelId = await h.linkChannel();
    const q = { action: 'send', channelId, text: 'Question', requestId: 'q', to: h.b };
    const first = await h.ask(h.a, q);
    if (!first.ok || !first.messageId) throw new Error('Expected question');
    const read = { action: 'read', channelId };
    expect(await h.ask(h.b, read)).toMatchObject({ messages: [{ replyAllowed: true }] });
    value(await h.live.control(agent(), h.a, { action: 'pause' }));
    expect(await h.ask(h.b, read)).toMatchObject({ messages: [{ replyAllowed: false }] });
    value(await h.live.control(agent(), h.a, { action: 'resume' }));
    const link = { action: 'link' as const, channelId, runId: h.a };
    const direct = { action: 'send', channelId, text: 'Update', requestId: 'd', to: h.a };
    const receipt = await h.ask(h.b, direct);
    expect(receipt.ok).toBe(true);
    value(await h.live.channel(owner(), { ...link, unlink: true }));
    expect(await h.ask(h.b, direct)).toEqual(receipt);
    value(await h.live.channel(owner(), link));
    expect(await h.ask(h.b, { action: 'read', channelId })).toMatchObject({
      messages: [{ id: first.messageId, replyAllowed: false }, { text: 'Update' }],
    });
    const reply = { action: 'send', channelId, replyTo: first.messageId, text: 'Too late', requestId: 'r' };
    expect(await h.ask(h.b, reply)).toMatchObject({ ok: false });
    expect(await h.ask(h.a, { action: 'read', channelId })).toMatchObject({ messages: [] });
  });

  it('reports the owner channel limit only for eligible sessions and preserves retries at the limit', async () => {
    const h = await running();
    const channelId = await h.linkChannel();
    await h.db
      .prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 99)
      INSERT INTO swarm_channels (owner,id,name,members,initial,created_at)
      SELECT owner,'sch_' || printf('%032x',i),name,members,initial,created_at FROM swarm_channels,n WHERE id=?`)
      .bind(channelId)
      .run();
    expect(await h.linkChannel()).toBe(channelId);
    const extra = { ...h.create, requestId: 'over' };
    expect(code(await h.live.channel(owner(), extra))).toBe('limit_reached');
    expect(code(await h.live.channel(agent({ grantId: 'other' }), extra))).toBe('not_found');
  });

  it('bounds broadcasts even across retries', async () => {
    const h = await running();
    const channelId = await h.linkChannel();
    const send = (i: number) => h.ask(h.a, { action: 'send', channelId, text: 'Fact', requestId: `q${i}` });
    for (let i = 0; i < 5; i++) expect(await send(i)).toMatchObject({ ok: true });
    expect(await send(5)).toMatchObject({ ok: false });
    expect(await send(0)).toMatchObject({ ok: true });
  });
});
