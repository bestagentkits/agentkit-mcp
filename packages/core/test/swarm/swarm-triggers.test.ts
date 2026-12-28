import type { ScriptStep } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../src/artifacts/artifact-service.js';
import { parseConfig } from '../../src/config.js';
import { createRateLimiter } from '../../src/modules/gateway/rate-limit.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import type { GitHubStatusConnector, StatusComment } from '../../src/swarm/github-connection.js';
import { SimulatedLedger } from '../../src/swarm/ledger.js';
import { NO_OPERATOR_LIMITS } from '../../src/swarm/spend-limits.js';
import { createStatusComments } from '../../src/swarm/triggers/comments.js';
import { parseGitHubDelivery, verifyGitHubSignature } from '../../src/swarm/triggers/github-delivery.js';
import { GITHUB_WEBHOOK_PATH } from '../../src/swarm/triggers/route.js';
import { createTriggerService, TriggerInput } from '../../src/swarm/triggers/service.js';
import { createTriggerStore, purgeTriggerRecords } from '../../src/swarm/triggers/store.js';
import { createGatewayHarness, KEYRING } from '../gateway/gateway-harness.js';
import { createGitHubFake } from './github-fake.js';
import { agent, CONSOLE, code, createSwarmHarness, owner, SWARM_ON, value } from './swarm-harness.js';

/** Built at run time, so that no secret stands in the source. */
const SECRET = ['webhook', 'test', crypto.randomUUID()].join('-');
const PRIVATE_TEXT = 'do-not-leak-this-comment';

async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return `sha256=${Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

interface Event {
  event?: string;
  action?: string;
  at: number;
  sender?: { id: number; login: string; type?: string };
  issue?: Record<string, unknown>;
  comment?: string;
  label?: string;
  assignee?: string;
  installationId?: number;
}

/** A delivery body of GitHub, with the fields the gateway reads and some it must ignore. */
function payload(input: Event) {
  const event = input.event ?? 'issues';
  const at = new Date(input.at).toISOString();
  return {
    event,
    text: JSON.stringify({
      action: input.action ?? (event === 'issues' ? 'labeled' : 'created'),
      repository: { id: 7001, full_name: 'acme/app' },
      installation: { id: input.installationId ?? 501 },
      sender: { type: 'User', ...(input.sender ?? { id: 101, login: 'Octo-Ann' }) },
      issue: { number: 12, state: 'open', updated_at: at, title: PRIVATE_TEXT, body: PRIVATE_TEXT, ...input.issue },
      ...(event === 'issues' ? { label: { name: input.label ?? 'ai-handle' } } : {}),
      ...(input.assignee ? { assignee: { id: 101, login: input.assignee, type: 'User' } } : {}),
      ...(event === 'issue_comment' ? { comment: { body: input.comment ?? '/agentkit run', created_at: at } } : {}),
    }),
  };
}

const RULE: TriggerInput = {
  repository: 'acme/app',
  triggers: ['labeled', 'assigned', 'comment'],
  perRunMicros: 5_000_000,
  perDayMicros: 10_000_000,
  activate: true,
};

async function harness(more: { ownerSubject?: string; script?: ScriptStep[]; ciFix?: boolean } = {}) {
  const { script, ciFix, ...options } = more;
  const h = await createSwarmHarness(script);
  const status = statusFake();
  const comments = createStatusComments({
    db: h.db,
    now: () => h.clock.now,
    connector: status.connector,
    consoleUrl: 'https://gw.test/console/swarm',
  });
  const github = createGitHubFake();
  const access = { connector: github.connector, origin: 'https://gw.test' };
  const service = ciFix
    ? h.serviceOver(h.db, undefined, access, undefined, undefined, undefined, undefined, true)
    : h.serviceOver(h.db, undefined, access);
  const { url } = value(await service.connectGitHub(owner()));
  value(await service.completeGitHub(owner(), github.signIn(url, 101)));
  const triggers = createTriggerService({
    db: h.db,
    audit: (await import('../../src/audit/audit.js')).sqlAuditSink(h.db),
    now: () => h.clock.now,
    deciderClientId: CONSOLE,
    swarm: service,
    github: github.connector,
    rateLimiter: createRateLimiter(h.db, { now: () => h.clock.now }),
    comments,
    ...options,
  });
  const rule = async (input: Partial<TriggerInput> = {}) => {
    const made = value(await triggers.create(owner(), { ...RULE, ...input })).trigger;
    if (!made) throw new Error('Expected a rule');
    return made;
  };
  const send = async (event: Partial<Event> = {}) => {
    const { event: name, text } = payload({ at: h.clock.now, ...event });
    const parsed = parseGitHubDelivery(name, text);
    if (!parsed.ok) return { outcome: 'ignored' as const, reason: parsed.ignored };
    return triggers.deliver(parsed.delivery, new TextEncoder().encode(text));
  };
  const comment = (more: Partial<Event> = {}) => send({ event: 'issue_comment', ...more });
  const runs = () =>
    h.rows<{ id: string; client_id: string; cap_micros: number; ending: string | null }>(
      'SELECT id, client_id, cap_micros, ending FROM swarm_runs ORDER BY created_at',
    );
  return { ...h, github, service, triggers, rule, send, comment, runs, status, comments };
}

/** The `GitHubStatus` entrypoint: one comment per key, and what was asked of it. */
function statusFake() {
  const calls: StatusComment[] = [];
  const written = new Map<string, StatusComment & { id: number }>();
  const state = { permitted: true, failing: null as string | null };
  const refuse = (reason: string) => ({ ok: false as const, reason, error: { message: 'No' } });
  const connector: GitHubStatusConnector = {
    permitted: async () => ({ ok: true, permitted: state.permitted }),
    comment: async (request) => {
      calls.push(request);
      if (!state.permitted) return refuse('permission_missing');
      if (state.failing === 'throw') throw new Error('lost');
      if (state.failing) return refuse(state.failing);
      const before = written.get(request.key);
      if (!before && !request.create) return { ok: true, commentId: null };
      const id = before?.id ?? written.size + 1;
      written.set(request.key, { ...request, id });
      return { ok: true, commentId: id };
    },
  };
  return { connector, calls, written, state, all: () => [...written.values()] };
}

const runId = (result: { outcome: string; runId?: string | null }) => {
  if (!result.runId) throw new Error(`Expected a run, got ${JSON.stringify(result)}`);
  return result.runId;
};

describe('the delivery', () => {
  it('is authentic only with a signature over the exact bytes', async () => {
    const bytes = new TextEncoder().encode('{"a":1}');
    const good = await sign('{"a":1}');
    expect(await verifyGitHubSignature(SECRET, good, bytes)).toBe(true);
    expect(await verifyGitHubSignature(SECRET, good, new TextEncoder().encode('{"a": 1}'))).toBe(false);
    expect(await verifyGitHubSignature(SECRET, await sign('{"a":1}', `${SECRET}x`), bytes)).toBe(false);
    expect(await verifyGitHubSignature(SECRET, null, bytes)).toBe(false);
  });

  it('ignores bots, pull requests and forks, edits and text that is not the command', () => {
    const read = (event: Partial<Event>) => {
      const { event: name, text } = payload({ at: 0, ...event });
      const parsed = parseGitHubDelivery(name, text);
      return parsed.ok ? 'ok' : parsed.ignored;
    };
    expect(read({})).toBe('ok');
    expect(read({ sender: { id: 1, login: 'agentkit[bot]', type: 'Bot' } })).toBe('bot');
    expect(read({ event: 'pull_request', action: 'opened' })).toBe('unsupported_event');
    expect(read({ event: 'issue_comment', issue: { pull_request: { url: 'fork' } } })).toBe('pull_request');
    expect(read({ action: 'edited' })).toBe('unsupported_action');
    expect(read({ event: 'issue_comment', action: 'edited' })).toBe('unsupported_action');
    expect(read({ label: 'bug' })).toBe('other_label');
    expect(read({ event: 'issue_comment', comment: 'please /agentkit run' })).toBe('no_command');
    expect(read({ issue: { state: 'closed' } })).toBe('issue_closed');
  });
});

describe('a trigger rule', () => {
  const capabilities = async (h: Awaited<ReturnType<typeof harness>>) => {
    const [row] = await h.rows<{ request: string }>('SELECT request FROM swarm_runs');
    return (JSON.parse(row?.request ?? '{}') as { capabilities: string[] }).capabilities;
  };

  it('pushes no fixes when it was saved with them turned off', async () => {
    const h = await harness({ ciFix: true });
    const quote = value(await h.triggers.create(owner(), { ...RULE, activate: false }));
    expect(quote.updatesDraft).toBe(true);
    expect(value(await h.service.github(owner())).fixesChecks).toBe(true);
    expect((await h.rule({ updatesDraft: false })).updatesDraft).toBe(false);
    await h.send();
    expect(await capabilities(h)).toContain('repo.publish_draft');
    expect(await capabilities(h)).not.toContain('repo.update_draft');
  });

  it('starts runs which may push them by default', async () => {
    const h = await harness({ ciFix: true });
    expect((await h.rule()).updatesDraft).toBe(true);
    await h.send();
    expect(await capabilities(h)).toContain('repo.update_draft');
  });

  it('takes no such right while the gateway does not offer it', async () => {
    const h = await harness();
    expect((await h.rule({ updatesDraft: true })).updatesDraft).toBe(false);
    expect(value(await h.service.github(owner())).fixesChecks).toBeUndefined();
  });

  it('is estimated first, made by the person only, and one to a repository', async () => {
    const h = await harness();
    const dry = value(await h.triggers.create(owner(), { ...RULE, activate: false }));
    expect(dry).toMatchObject({
      trigger: null,
      estimate: { runsPerDay: 2, simulated: true },
      decision: { wouldStart: true, blockedBy: null },
    });
    expect(await h.rows('SELECT * FROM swarm_triggers')).toEqual([]);
    expect(code(await h.triggers.create(agent(), RULE))).toBe('separation_of_duties');
    expect(code(await h.triggers.create(owner({ scopes: ['swarm:manage', 'swarm:run'] }), RULE))).toBe(
      'separation_of_duties',
    );
    expect(code(await h.triggers.create(owner(), { ...RULE, repository: 'other/app' }))).toBe('repository_not_allowed');
    await h.rule();
    expect(code(await h.triggers.create(owner(), RULE))).toBe('state_conflict');
    expect(await h.runs()).toEqual([]);
  });

  it('starts one run of the owner under its limit, and links every repeat to it', async () => {
    const h = await harness();
    const rule = await h.rule();
    const first = await h.send();
    expect(first.outcome).toBe('started');
    const id = runId(first);
    expect(await h.runs()).toMatchObject([{ id, client_id: `github-trigger:${rule.id}`, cap_micros: 5_000_000 }]);
    // The same bytes again, another trigger for the same issue, and the command while it works.
    expect(await h.send()).toEqual({ outcome: 'duplicate', runId: id });
    expect(await h.send({ action: 'assigned', assignee: 'octo-ann' })).toEqual({ outcome: 'linked', runId: id });
    h.clock.now += 1_000;
    expect(await h.comment()).toEqual({ outcome: 'linked', runId: id });
    expect(await h.runs()).toHaveLength(1);
    const audit = await h.rows('SELECT * FROM audit_events');
    expect(JSON.stringify(audit)).not.toContain(PRIVATE_TEXT);
  });

  it('starts one run when two triggers arrive together', async () => {
    const h = await harness();
    await h.rule();
    const results = await Promise.all([h.send(), h.comment()]);
    expect(await h.runs()).toHaveLength(1);
    expect(results.filter(({ outcome }) => outcome === 'started').length).toBeLessThanOrEqual(1);
  });

  it('takes the command as a new request only after the run ended; a label stays a retry', async () => {
    const h = await harness();
    await h.rule();
    const id = runId(await h.send());
    await h.later();
    value(await h.service.status(owner(), id));
    h.clock.now += 60_000;
    expect(await h.send()).toEqual({ outcome: 'linked', runId: id });
    const second = await h.comment();
    expect(second.outcome).toBe('started');
    expect(runId(second)).not.toBe(id);
  });

  it('refuses a stale event, another installation and whoever it does not name or GitHub no longer lets push', async () => {
    const h = await harness();
    await h.rule({ actors: ['octo-ben'] });
    const refused = (reason: string) => ({ outcome: 'refused', reason, retryable: false });
    expect(await h.send({ at: h.clock.now - 2 * 3_600_000 })).toEqual(refused('stale_event'));
    expect(await h.send({ installationId: 999 })).toEqual(refused('installation_changed'));
    expect(await h.send({ sender: { id: 103, login: 'mallory' } })).toEqual(refused('actor_not_allowed'));
    h.github.app.push.delete(102);
    expect(await h.send({ sender: { id: 102, login: 'octo-ben' } })).toEqual(refused('actor_no_access'));
    h.github.app.push.delete(101);
    expect((await h.send()).outcome).toBe('refused');
    expect(await h.runs()).toEqual([]);
  });

  it('is revoked when GitHub is disconnected or another account is connected', async () => {
    const h = await harness();
    await h.rule();
    value(await h.service.disconnectGitHub(owner()));
    expect(await h.send()).toEqual({ outcome: 'ignored', reason: 'no_rule' });
    const connect = async (userId: number) => {
      const { url } = value(await h.service.connectGitHub(owner()));
      value(await h.service.completeGitHub(owner(), h.github.signIn(url, userId)));
    };
    await connect(101);
    await h.rule();
    await connect(101);
    expect((await h.rows<{ state: string }>("SELECT state FROM swarm_triggers WHERE state = 'active'")).length).toBe(1);
    await connect(102);
    expect(await h.rows("SELECT state FROM swarm_triggers WHERE state <> 'revoked'")).toEqual([]);
  });

  it('never asks and keeps nothing when the budget does not fit', async () => {
    const h = await harness();
    await h.rule();
    value(await h.service.lowerLimits(owner(), { perDayMicros: 1_000_000 }));
    const result = await h.send();
    expect(result.outcome).toBe('refused');
    expect(await h.runs()).toEqual([]);
    expect(await h.rows('SELECT * FROM swarm_approvals')).toEqual([]);
    expect(await h.rows('SELECT * FROM swarm_trigger_intents')).toEqual([]);
  });

  it('cannot use a saved rule to bypass a tighter repository ceiling', async () => {
    const h = await harness();
    await h.rule();
    value(await h.service.lowerLimits(owner(), { repositoryId: 7001, perRunMicros: 1_000_000 }));
    expect(await h.send()).toMatchObject({ outcome: 'refused' });
    expect(await h.runs()).toEqual([]);
    expect(await h.rows('SELECT * FROM swarm_approvals')).toEqual([]);
  });

  it('names the limit of the person that refused a run', async () => {
    const h = await harness();
    await h.rule();
    value(await h.service.lowerLimits(owner(), { perMonthMicros: 1_000_000 }));
    expect(await h.send()).toMatchObject({ outcome: 'refused', reason: 'your_month_limit' });
  });

  it('holds its own limit for a day', async () => {
    const h = await harness();
    await h.rule({ perDayMicros: 5_000_000 });
    const id = runId(await h.send());
    await h.later();
    value(await h.service.status(owner(), id));
    h.clock.now += 60_000;
    expect(await h.comment()).toMatchObject({ outcome: 'refused', reason: 'day_limit' });
  });

  it('accepts an optional monthly ceiling from the owner and records it with the rule', async () => {
    const h = await harness();
    for (const perMonthMicros of [0, 4_999_999, 5_000_000.5]) {
      expect(TriggerInput.safeParse({ ...RULE, perMonthMicros }).success).toBe(false);
    }
    const monthly = { ...RULE, perMonthMicros: 5_000_000 };
    expect(code(await h.triggers.create(agent(), monthly))).toBe('separation_of_duties');
    const dry = value(await h.triggers.create(owner(), { ...monthly, activate: false }));
    expect(dry.estimate).toMatchObject({ runsPerDay: 1, perMonthMicros: 5_000_000, reservedThisMonthMicros: 0 });
    expect(await h.rule(monthly)).toMatchObject({ perMonthMicros: 5_000_000 });
    const list = value(await h.triggers.list(owner(), { limit: 10, offset: 0 }));
    expect(list.triggers).toMatchObject([{ perMonthMicros: 5_000_000 }]);
    const [row] = await h.rows<{ detail: string }>(
      "SELECT detail FROM audit_events WHERE action = 'swarm.trigger.create'",
    );
    expect(JSON.parse(row?.detail ?? '{}')).toMatchObject({
      perRunMicros: 5_000_000,
      perDayMicros: 10_000_000,
      perMonthMicros: 5_000_000,
    });
  });

  it('keeps the full reservation after settlement, replacement and purge until the UTC month ends', async () => {
    const h = await harness();
    const monthly = { perMonthMicros: 5_000_000 };
    const first = await h.rule(monthly);
    const id = runId(await h.send());
    await h.later();
    value(await h.service.status(owner(), id));
    expect((await h.ledger(id)).release).toBeGreaterThan(0);
    h.clock.now += 2 * 86_400_000;
    expect(await h.comment()).toMatchObject({ outcome: 'refused', reason: 'month_limit' });
    await h.comments.postDue(10);
    expect(h.status.all()).toContainEqual(expect.objectContaining({ state: 'refused', reason: 'spending_limit' }));
    value(await h.triggers.change(owner(), first.id, 'revoke'));
    await h.db.prepare('DELETE FROM swarm_runs WHERE id = ?').bind(id).run();
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    const lower = { perRunMicros: 2_000_000, perMonthMicros: 4_000_000 };
    const dry = value(await h.triggers.create(owner(), { ...RULE, ...lower, activate: false }));
    expect(dry.estimate.reservedThisMonthMicros).toBe(5_000_000);
    expect(dry.decision).toEqual({ wouldStart: false, blockedBy: 'month_limit' });
    await h.rule(lower);
    h.clock.now = Date.parse('2026-12-31T23:59:59Z');
    expect(await h.send()).toMatchObject({ outcome: 'refused', reason: 'month_limit' });
    h.clock.now += 1_000;
    expect((await h.send()).outcome).toBe('started');
  });

  it('reserves at most one full cap when two issues compete for the last run this month', async () => {
    const h = await harness();
    await h.rule({ perMonthMicros: 5_000_000 });
    const store = createTriggerStore(h.db);
    const rule = await store.ruleOf(7001);
    if (!rule) throw new Error('Expected a stored rule');
    const key = { owner: rule.owner, repositoryId: rule.repositoryId, generation: 1 };
    const claimed = await Promise.all(
      [12, 13].map((issue) => store.claimIntent(rule, { ...key, issue }, h.clock.now, h.clock.now)),
    );
    expect(claimed.filter(Boolean)).toHaveLength(1);
    expect(await store.reserved(key.owner, key.repositoryId, h.clock.now)).toEqual({
      reservedTodayMicros: 5_000_000,
      reservedThisMonthMicros: 5_000_000,
    });
  });

  it('keeps the period ceiling when a concurrent retry gives the first reservation back', async () => {
    const h = await harness();
    h.github.app.issues.set(13, { title: 'A second task', body: '', truncated: false });
    await h.rule({ perDayMicros: 5_000_000 });
    const original = h.service.start;
    vi.spyOn(h.service, 'start').mockImplementationOnce(async (...args) => {
      // The first start is delayed. A retry is refused and releases this reservation.
      value(await h.service.stopAll(owner()));
      expect(await h.comment()).toMatchObject({ outcome: 'refused', reason: 'emergency_stopped' });
      value(await h.service.liftStop(owner()));
      const other = runId(await h.send({ issue: { number: 13 } }));
      await h.later();
      value(await h.service.status(owner(), other));
      return original(...args);
    });
    expect((await h.send()).outcome).toBe('refused');
    expect(await h.runs()).toHaveLength(1);
    expect(await h.rows('SELECT cap_micros FROM swarm_trigger_intents')).toEqual([{ cap_micros: 5_000_000 }]);
  });

  it('keeps a reservation when a retry fails after the run insert but before the id is recorded', async () => {
    const h = await harness();
    await h.rule({ perMonthMicros: 5_000_000 });
    const store = createTriggerStore(h.db);
    const rule = await store.ruleOf(7001);
    if (!rule) throw new Error('Expected a stored rule');
    const key = { owner: rule.owner, repositoryId: 7001, issue: 12, generation: 1 };
    const original = h.service.start;
    vi.spyOn(h.service, 'start').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      expect(await h.rows('SELECT run_id FROM swarm_trigger_intents')).toEqual([{ run_id: null }]);
      await store.dropIntent(rule, key);
      expect(await store.claimIntent(rule, { ...key, issue: 13 }, h.clock.now, h.clock.now)).toBe(false);
      return result;
    });
    const id = runId(await h.send());
    expect(await h.rows('SELECT run_id FROM swarm_trigger_intents')).toEqual([{ run_id: id }]);
  });

  it('cannot claim, attach or release another rule’s reservation under the same key', async () => {
    const h = await harness();
    const store = createTriggerStore(h.db);
    await h.rule();
    const first = await store.ruleOf(7001);
    if (!first) throw new Error('Expected a stored rule');
    const key = { owner: first.owner, repositoryId: 7001, issue: 12, generation: 1 };
    expect(await store.claimIntent(first, key, h.clock.now, h.clock.now)).toBe(true);
    await store.dropIntent(first, key);
    value(await h.triggers.change(owner(), first.id, 'revoke'));
    await h.rule();
    const second = await store.ruleOf(7001);
    if (!second) throw new Error('Expected a replacement rule');
    expect(await store.claimIntent(second, key, h.clock.now, h.clock.now)).toBe(true);
    expect(await store.claimIntent(first, key, h.clock.now, h.clock.now)).toBe(false);
    await store.dropIntent(first, key);
    await store.recordRun(first, key, 'stale');
    expect(await h.rows('SELECT rule_id, run_id FROM swarm_trigger_intents')).toEqual([
      { rule_id: second.id, run_id: null },
    ]);
  });

  it('never raises the cap reserved by a trigger, even through an owner decision', async () => {
    const h = await harness({ script: [{ do: 'approval', requestId: 'q', action: 'hold' }] });
    await h.rule({ perDayMicros: 5_000_000 });
    const id = runId(await h.send());
    await h.later();
    expect(value(await h.service.status(owner(), id)).raisableToMicros).toBe(5_000_000);
    expect(code(await h.service.decide(owner(), id, { action: 'raise_cap', capMicros: 6_000_000 }))).toBe(
      'limit_reached',
    );
    value(await h.service.decide(owner(), id, { action: 'raise_cap', capMicros: 5_000_000 }));
    for (const change of ['UPDATE swarm_triggers SET expires_at = 0', 'DELETE FROM swarm_triggers']) {
      await h.db.prepare(change).run();
      expect(value(await h.service.status(owner(), id)).raisableToMicros).toBe(5_000_000);
      expect(code(await h.service.decide(owner(), id, { action: 'raise_cap', capMicros: 6_000_000 }))).toBe(
        'limit_reached',
      );
    }
    const ledger = new SimulatedLedger(h.db, () => h.clock.now);
    expect(
      await ledger.raise({
        runId: id,
        capMicros: 6_000_000,
        within: { startedAt: h.clock.now, operator: NO_OPERATOR_LIMITS },
      }),
    ).toMatchObject({ ok: false, error: { code: 'limit_reached' } });
    expect((await h.ledger(id)).hold).toBe(5_000_000);
    expect(await h.runs()).toMatchObject([{ cap_micros: 5_000_000 }]);
    expect(await h.rows('SELECT cap_micros FROM swarm_trigger_intents')).toEqual([{ cap_micros: 5_000_000 }]);
  });

  it('keeps a cancelled run linked, and starts nothing while the owner stopped everything', async () => {
    const h = await harness();
    await h.rule();
    const id = runId(await h.send());
    value(await h.service.control(owner({ scopes: ['swarm:manage'] }), id, { action: 'cancel' }));
    await h.later();
    h.clock.now += 1_000;
    expect(await h.send()).toEqual({ outcome: 'linked', runId: id });
    value(await h.service.stopAll(owner()));
    h.clock.now += 60_000;
    expect(await h.comment()).toMatchObject({ outcome: 'refused', reason: 'emergency_stopped' });
  });

  it('pauses, resumes, expires and revokes, and revoking ends its run', async () => {
    const h = await harness();
    const rule = await h.rule({ expiresInDays: 1 });
    value(await h.triggers.change(owner(), rule.id, 'pause'));
    expect(await h.send()).toMatchObject({ outcome: 'refused', reason: 'rule_paused' });
    expect(code(await h.triggers.change(agent(), rule.id, 'resume'))).toBe('separation_of_duties');
    value(await h.triggers.change(owner(), rule.id, 'resume'));
    h.clock.now += 1_000;
    expect((await h.send()).outcome).toBe('started');
    value(await h.triggers.change(owner(), rule.id, 'revoke'));
    expect((await h.runs())[0]?.ending).toBe('revoke');
    expect(await h.send({ at: h.clock.now + 1_000 })).toEqual({ outcome: 'ignored', reason: 'no_rule' });
    expect(code(await h.triggers.change(owner(), rule.id, 'resume'))).toBe('state_conflict');
    const next = await h.rule({ expiresInDays: 1 });
    h.clock.now += 2 * 86_400_000;
    expect(await h.send()).toMatchObject({ outcome: 'refused', reason: 'rule_expired' });
    expect(code(await h.triggers.change(owner(), next.id, 'resume'))).toBe('state_conflict');
    // An expired rule makes room for a new one.
    await h.rule();
  });
});

describe('what keeps a rule from outliving its owner', () => {
  const refused = (reason: string) => ({ outcome: 'refused', reason, retryable: false });

  it('asks for a sign-in after 14 days without the owner, and takes one', async () => {
    const h = await harness();
    await h.rule({ expiresInDays: 90 });
    h.clock.now += 15 * 86_400_000;
    expect(await h.send()).toEqual(refused('owner_sign_in_needed'));
    await h.triggers.seen(owner({ subject: 'somebody-else' }));
    await h.triggers.seen(agent());
    expect(await h.send()).toEqual(refused('owner_sign_in_needed'));
    await h.triggers.seen(owner());
    expect((await h.send()).outcome).toBe('started');
  });

  it.each(['installation_suspended', 'permission_missing'])(
    'leaves the holder its rule when GitHub answers %s',
    async (reason) => {
      const h = await harness();
      const held = await h.rule();
      const other = owner({ subject: 'user-2' });
      const { url } = value(await h.service.connectGitHub(other));
      value(await h.service.completeGitHub(other, h.github.signIn(url, 102)));
      const confirm = vi
        .spyOn(h.github.connector, 'confirm')
        .mockResolvedValue({ ok: false, reason, error: { message: 'Refused' } });
      expect(code(await h.triggers.create(other, RULE))).toBe('state_conflict');
      expect(confirm).toHaveBeenCalledOnce();
      expect(await h.rows(`SELECT state FROM swarm_triggers WHERE id = '${held.id}'`)).toEqual([{ state: 'active' }]);
    },
  );

  it('refuses a rule of another account where the gateway is pinned to one owner', async () => {
    const h = await harness({ ownerSubject: 'the-pinned-owner' });
    await h.rule();
    expect(await h.send()).toEqual(refused('owner_not_allowed'));
    expect(await h.runs()).toEqual([]);
  });

  it('gives the repository to another person once its holder lost access', async () => {
    const h = await harness();
    const held = await h.rule();
    const other = owner({ subject: 'user-2' });
    const { url } = value(await h.service.connectGitHub(other));
    value(await h.service.completeGitHub(other, h.github.signIn(url, 102)));
    expect(code(await h.triggers.create(other, RULE))).toBe('state_conflict');
    h.github.app.push.delete(101);
    expect(value(await h.triggers.create(other, RULE)).trigger).not.toBeNull();
    expect(await h.rows(`SELECT state FROM swarm_triggers WHERE id = '${held.id}'`)).toEqual([{ state: 'revoked' }]);
    const revoked = await h.rows<{ subject: string; detail: string | null }>(
      `SELECT subject, detail FROM audit_events WHERE action = 'swarm.trigger.revoke' AND target = '${held.id}'`,
    );
    expect(revoked.map(({ subject }) => subject).sort()).toEqual(['user-1', 'user-2']);
    expect(JSON.parse(revoked.find(({ subject }) => subject === 'user-1')?.detail ?? '{}')).toEqual({
      reason: 'access_lost',
    });
  });
});

describe('what a delivery leaves behind', () => {
  const finished = async (h: Awaited<ReturnType<typeof harness>>, id: string) => {
    await h.later();
    value(await h.service.status(owner(), id));
  };

  it('takes no command written while the earlier run worked, also when delivered after it ended', async () => {
    const h = await harness();
    await h.rule();
    const id = runId(await h.send());
    h.clock.now += 1_000;
    const written = h.clock.now;
    await finished(h, id);
    h.clock.now += 1_000;
    expect(await h.comment({ at: written })).toEqual({ outcome: 'linked', runId: id });
    expect(await h.runs()).toHaveLength(1);
  });

  it('handles again a body whose request died before it had an outcome', async () => {
    const h = await harness();
    await h.rule();
    const { text } = payload({ at: h.clock.now });
    const digest = await sha256Hex(new TextEncoder().encode(text));
    await h.db
      .prepare('INSERT INTO swarm_trigger_deliveries (body_digest, received_at) VALUES (?, ?)')
      .bind(digest, h.clock.now)
      .run();
    expect((await h.send()).outcome).toBe('started');
    expect((await h.send()).outcome).toBe('duplicate');
  });

  it('records who triggered and how, and one row an hour for strangers', async () => {
    const h = await harness();
    await h.rule();
    await h.send();
    const stranger = { id: 103, login: 'mallory' };
    for (let n = 0; n < 4; n += 1) await h.comment({ sender: stranger, at: h.clock.now - n * 1000 });
    const rows = () =>
      h.rows<{ detail: string }>("SELECT detail FROM audit_events WHERE action = 'swarm.trigger.delivery'");
    const details = (await rows()).map(({ detail }) => JSON.parse(detail));
    expect(details).toHaveLength(2);
    expect(details[0]).toMatchObject({ senderId: 101, kind: 'labeled' });
    expect(details[1]).toMatchObject({ senderId: 103, kind: 'comment', reason: 'actor_not_allowed' });
    h.clock.now += 3_600_001;
    await h.comment({ sender: stranger });
    expect(await rows()).toHaveLength(3);
  });

  it('limits the deliveries of one rule', async () => {
    const h = await harness();
    await h.rule();
    const reasons: string[] = [];
    for (let n = 0; n < 40; n += 1) {
      const result = await h.comment({ at: h.clock.now - n * 1000 });
      reasons.push('reason' in result ? result.reason : result.outcome);
    }
    expect(reasons).toContain('rate_limited');
  });

  it('lists the last outcomes with the rule, without those of strangers', async () => {
    const h = await harness();
    await h.rule();
    const id = runId(await h.send());
    value(await h.service.stopAll(owner()));
    h.clock.now += 60_000;
    await h.comment({ sender: { id: 103, login: 'mallory' } });
    await h.later();
    value(await h.service.status(owner(), id));
    h.clock.now += 1_000;
    await h.comment();
    const list = value(await h.triggers.list(owner(), { limit: 10, offset: 0 }));
    expect(list.total).toBe(1);
    expect(list.triggers[0]?.lastOutcomes).toMatchObject([
      { issue: 12, kind: 'comment', result: 'refused', reason: 'emergency_stopped' },
      { issue: 12, kind: 'labeled', result: 'started' },
    ]);
    expect(JSON.stringify(list)).not.toContain(PRIVATE_TEXT);
  });

  it('names a failing App as that, not as a person without access', async () => {
    for (const [reason, answered] of [
      ['installation_suspended', 'app_suspended'],
      ['permission_missing', 'app_permission_missing'],
      ['not_configured', 'github_not_configured'],
    ] as const) {
      const h = await harness();
      await h.rule();
      h.github.connector.confirm = async () => ({ ok: false, reason, error: { message: 'No' } });
      expect(await h.send()).toMatchObject({ outcome: 'refused', reason: answered });
    }
  });

  it('is not activated when its run would be refused', async () => {
    const h = await harness();
    value(await h.service.lowerLimits(owner(), { perRunMicros: 1_000_000 }));
    expect((await h.triggers.create(owner(), RULE)).ok).toBe(false);
    expect(await h.rows('SELECT * FROM swarm_triggers')).toEqual([]);
  });

  it('leaves one audit row an hour for what it refuses before the rate limit', async () => {
    const h = await harness();
    const rule = await h.rule();
    value(await h.triggers.change(owner(), rule.id, 'pause'));
    for (let n = 0; n < 4; n += 1) {
      expect(await h.comment({ at: h.clock.now - n * 1000 })).toMatchObject({ reason: 'rule_paused' });
    }
    const rows = () => h.rows("SELECT 1 FROM audit_events WHERE action = 'swarm.trigger.delivery'");
    expect(await rows()).toHaveLength(1);
    h.clock.now += 3_600_001;
    await h.comment();
    expect(await rows()).toHaveLength(2);
  });

  it('is replaced while a run works, but not with a limit that needs an approval', async () => {
    const h = await harness();
    const first = await h.rule();
    await h.send();
    value(await h.triggers.change(owner(), first.id, 'revoke'));
    // The revoked run is still on record as working.
    value(await h.service.lowerLimits(owner(), { perRunMicros: 1_000_000 }));
    expect(code(await h.triggers.create(owner(), RULE))).toBe('limit_reached');
    const made = value(await h.triggers.create(owner(), { ...RULE, perRunMicros: 1_000_000 }));
    expect(made.decision).toEqual({ wouldStart: false, blockedBy: 'run_limit' });
    expect(made.trigger).not.toBeNull();
  });

  it('keeps the intent of a run whose id was never recorded', async () => {
    const h = await harness();
    await h.rule();
    const id = runId(await h.send());
    // As after a crash between the start and the record of its run.
    await h.db.prepare('UPDATE swarm_trigger_intents SET run_id = NULL').run();
    h.clock.now += 2 * 86_400_000;
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    expect(await h.rows('SELECT generation FROM swarm_trigger_intents')).toHaveLength(1);
    await h.db.prepare('DELETE FROM swarm_runs WHERE id = ?').bind(id).run();
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    expect(await h.rows('SELECT generation FROM swarm_trigger_intents')).toHaveLength(1);
    h.clock.now = Date.parse('2027-01-01T00:00:00Z');
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    expect(await h.rows('SELECT generation FROM swarm_trigger_intents')).toEqual([]);
  });

  it('links no label to a purged run or across rules, and is purged itself', async () => {
    const h = await harness();
    const first = await h.rule();
    const id = runId(await h.send());
    await finished(h, id);
    await h.db.prepare("UPDATE swarm_runs SET content_state = 'purged' WHERE id = ?").bind(id).run();
    h.clock.now += 1_000;
    const second = runId(await h.send());
    expect(second).not.toBe(id);
    await finished(h, second);
    value(await h.triggers.change(owner(), first.id, 'revoke'));
    await h.rule();
    h.clock.now += 86_400_000;
    const third = await h.send();
    expect(third.outcome).toBe('started');
    await finished(h, runId(third));
    h.clock.now += 2 * 86_400_000;
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    expect(await h.rows('SELECT * FROM swarm_trigger_deliveries')).toEqual([]);
    // An intent stays as long as its run is on record.
    expect(await h.rows('SELECT generation FROM swarm_trigger_intents')).toHaveLength(3);
    await h.db.prepare('DELETE FROM swarm_runs WHERE id = ?').bind(id).run();
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    expect(await h.rows('SELECT generation FROM swarm_trigger_intents')).toHaveLength(3);
    h.clock.now = Date.parse('2027-01-01T00:00:00Z');
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    expect(await h.rows('SELECT generation FROM swarm_trigger_intents')).toHaveLength(2);
  });
});

describe('the status comment', () => {
  const PULL = 'https://github.com/acme/app/pull/34';
  const DRAFT: ScriptStep[] = [
    { do: 'model', worstMicros: 50_000, actualMicros: 30_000 },
    { do: 'effect', key: 'pr', capability: 'sandbox.exec', kind: 'pull_request', target: 'acme/app', receipt: PULL },
    { do: 'finish', summary: 'do-not-leak-this-summary' },
  ];
  const finish = async (h: Awaited<ReturnType<typeof harness>>, id: string) => {
    await h.later();
    value(await h.service.status(owner(), id));
    await h.comments.postDue(10);
  };

  it('is written once for a run and then edited to its end, with the draft', async () => {
    const h = await harness({ script: DRAFT });
    const rule = await h.rule();
    const id = runId(await h.send());
    await Promise.all([h.comments.postDue(10), h.comments.postDue(10)]);
    expect(await h.send()).toEqual({ outcome: 'duplicate', runId: id });
    expect(await h.send({ action: 'assigned', assignee: 'octo-ann' })).toEqual({ outcome: 'linked', runId: id });
    expect(h.status.calls).toHaveLength(1);
    expect(h.status.calls[0]).toMatchObject({
      key: `${rule.id}-12-1`,
      issue: 12,
      state: 'started',
      reason: null,
      pullRequest: null,
      consoleUrl: `https://gw.test/console/swarm/${id}`,
      commentId: null,
      create: true,
    });
    // Nothing is due while the run works.
    expect(await h.comments.postDue(10)).toBe(0);
    await finish(h, id);
    await h.comments.postDue(10);
    expect(h.status.calls).toHaveLength(2);
    expect(h.status.all()).toMatchObject([{ id: 1, state: 'finished', pullRequest: 34, commentId: 1 }]);
    expect(JSON.stringify(h.status.calls)).not.toContain('do-not-leak');
  });

  it('only puts right what stands once the rule is revoked or the account disconnected', async () => {
    for (const end of ['revoke', 'disconnect', 'disconnect before the comment'] as const) {
      const h = await harness({ script: [{ do: 'hang' }] });
      const rule = await h.rule();
      const id = runId(await h.send());
      if (end !== 'disconnect before the comment') await h.comments.postDue(10);
      if (end === 'revoke') value(await h.triggers.change(owner(), rule.id, 'revoke'));
      else value(await h.service.disconnectGitHub(owner()));
      await finish(h, id);
      expect(h.status.calls.at(-1), end).toMatchObject({ create: false });
      if (end === 'disconnect before the comment') expect(h.status.all()).toEqual([]);
      else expect(h.status.all()).toMatchObject([{ state: 'stopped', reason: 'cancelled' }]);
    }
  });

  it('never fails a run when it cannot be written, and is tried again later', async () => {
    for (const failing of ['throw', 'unavailable']) {
      const h = await harness();
      await h.rule();
      h.status.state.failing = failing;
      expect((await h.send()).outcome).toBe('started');
      await h.comments.postDue(10);
      expect(await h.comments.postDue(10)).toBe(0);
      h.status.state.failing = null;
      h.clock.now += 61_000;
      expect(await h.comments.postDue(10)).toBe(1);
      expect(h.status.all()).toHaveLength(1);
      expect((await h.runs())[0]?.ending).toBeNull();
    }
    const h = await harness();
    await h.rule();
    h.status.state.failing = 'refused';
    await h.send();
    for (let n = 0; n < 12; n += 1) {
      await h.comments.postDue(10);
      h.clock.now += 3_600_001;
    }
    expect(h.status.calls).toHaveLength(8);
  });

  it('says on the console that the App may not comment, and starts the work anyway', async () => {
    const h = await harness();
    h.status.state.permitted = false;
    const made = value(await h.triggers.create(owner(), RULE));
    expect(made).toMatchObject({ comments: 'permission_missing', trigger: { commentsBlocked: true } });
    expect((await h.send()).outcome).toBe('started');
    await h.comments.postDue(10);
    const listed = async () => value(await h.triggers.list(owner(), { limit: 10, offset: 0 })).triggers[0];
    expect(await listed()).toMatchObject({ commentsBlocked: true });
    expect(await h.comments.postDue(10)).toBe(0);
    h.status.state.permitted = true;
    await h.send({ issue: { number: 13 } });
    h.clock.now += 1_000;
    await h.comments.postDue(10);
    // Refused while the first run works; the comment that says so shows the permission is there now.
    expect(await listed()).toMatchObject({ commentsBlocked: false });
  });

  it('tells a refusal with fixed words, to people who may ask only, and reuses the comment', async () => {
    const h = await harness();
    await h.rule();
    await h.comment({ sender: { id: 103, login: 'mallory' } });
    await h.comment({ at: h.clock.now - 2 * 3_600_000 });
    expect(await h.comments.postDue(10)).toBe(0);
    value(await h.service.stopAll(owner()));
    expect(await h.send()).toMatchObject({ outcome: 'refused', reason: 'emergency_stopped' });
    await h.comments.postDue(10);
    expect(h.status.all()).toMatchObject([
      { state: 'refused', reason: 'owner_stopped', consoleUrl: 'https://gw.test/console/swarm/triggers' },
    ]);
    value(await h.service.liftStop(owner()));
    h.clock.now += 1_000;
    const id = runId(await h.comment());
    await h.comments.postDue(10);
    expect(h.status.all()).toMatchObject([{ id: 1, state: 'started', commentId: 1 }]);
    expect(h.status.calls.at(-1)?.consoleUrl).toBe(`https://gw.test/console/swarm/${id}`);
  });

  it.each(['before', 'after'])('never reports a spending limit if the rule ends %s reservation', async (when) => {
    for (const [change, reason] of [
      ["state = 'paused'", 'rule_paused'],
      ["state = 'revoked'", 'rule_revoked'],
      ['expires_at = 0', 'rule_expired'],
    ]) {
      const h = await harness();
      await h.rule();
      const end = () => h.db.prepare(`UPDATE swarm_triggers SET ${change}`).run();
      if (when === 'before') {
        const { confirm } = h.github.connector;
        h.github.connector.confirm = async (request) => {
          await end();
          return confirm(request);
        };
      } else {
        const original = h.service.start;
        vi.spyOn(h.service, 'start').mockImplementationOnce(async (...args) => {
          await end();
          return original(...args);
        });
      }
      expect(await h.comment()).toMatchObject({ outcome: 'refused', reason });
      expect(await h.rows('SELECT * FROM swarm_trigger_comments'), change).toEqual([]);
      expect(await h.rows('SELECT * FROM swarm_trigger_intents')).toEqual([]);
      expect(await h.runs()).toEqual([]);
      expect(await h.rows('SELECT * FROM swarm_ledger')).toEqual([]);
    }
  });

  it('cannot start work again: a comment of an App or a bot is no command', () => {
    const own = JSON.parse(payload({ event: 'issue_comment', at: 0 }).text);
    own.comment.performed_via_github_app = { id: 4711 };
    expect(parseGitHubDelivery('issue_comment', JSON.stringify(own))).toEqual({ ok: false, ignored: 'bot' });
  });

  it('is purged with the intent it belongs to', async () => {
    const h = await harness();
    await h.rule();
    const id = runId(await h.send());
    await finish(h, id);
    h.clock.now += 2 * 86_400_000;
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    expect(await h.rows('SELECT * FROM swarm_trigger_comments')).toHaveLength(1);
    await h.db.prepare('DELETE FROM swarm_runs WHERE id = ?').bind(id).run();
    h.clock.now = Date.parse('2027-01-01T00:00:00Z');
    await purgeTriggerRecords(h.db, h.clock.now, 100);
    expect(await h.rows('SELECT * FROM swarm_trigger_comments')).toEqual([]);
  });
});

describe('the webhook route', () => {
  const on = {
    ...SWARM_ON,
    SWARM_GITHUB_ENABLED: 'true',
    SWARM_GITHUB_TRIGGERS_ENABLED: 'true',
    SWARM_GITHUB_WEBHOOK_SECRET: SECRET,
  };

  async function gateway(settings: Record<string, string>) {
    const fake = await createSwarmHarness();
    const module = createSwarmModule({ runtime: fake.link.runtime, github: createGitHubFake().connector });
    const h = await createGatewayHarness(settings, {}, { extraModules: [module] });
    const post = (body: string, headers: Record<string, string>) =>
      h.fetchApp(`https://gw.test${GITHUB_WEBHOOK_PATH}`, { method: 'POST', headers, body });
    return Object.assign(post, { api: h.api, token: h.token, db: h.db });
  }

  it('takes a signed delivery without a token and answers only the outcome', async () => {
    const post = await gateway(on);
    const { event, text } = payload({ at: Date.now() });
    const headers = async (body: string) => ({ 'x-github-event': event, 'x-hub-signature-256': await sign(body) });
    const good = await post(text, await headers(text));
    expect([good.status, await good.json()]).toEqual([202, { outcome: 'ignored', reason: 'no_rule' }]);
    expect((await post(`${text} `, await headers(text))).status).toBe(401);
    expect((await post(text, { 'x-github-event': event })).status).toBe(401);
    expect((await post('{', await headers('{'))).status).toBe(400);
    expect((await post(text, { 'x-github-event': event, 'x-hub-signature-256': 'sha256=00' })).status).toBe(401);
    const large = 'x'.repeat(1_100_000);
    expect((await post(large, await headers(large))).status).toBe(413);
  });

  it('manages rules over REST for the person only', async () => {
    const post = await gateway(on);
    const person = await post.token('swarm:read swarm:manage', 'user-1', CONSOLE);
    const app = await post.token('swarm:read swarm:run');
    expect((await post.api('POST', '/swarm/triggers', app, RULE)).status).toBe(403);
    expect((await post.api('GET', '/swarm/triggers', person)).json).toEqual({
      triggers: [],
      total: 0,
      limit: expect.any(Number),
      offset: 0,
    });
    expect((await post.api('POST', '/swarm/triggers', person, RULE)).json.error).toBe('github_not_connected');
    expect((await post.api('POST', '/swarm/triggers/swt_unknown/pause', person, {})).status).toBe(404);
  });

  it('counts the owner as seen only for the person on the console', async () => {
    const post = await gateway(on);
    const app = await post.token('swarm:read swarm:run', 'user-1');
    // The first request creates the schema.
    expect((await post.api('GET', '/swarm/runs', app)).status).toBe(200);
    await post.db
      .prepare(
        `INSERT INTO swarm_triggers (id, owner, client_id, repository_id, repository, installation_id,
           github_user_id, triggers, actors, assignee, per_run_micros, per_day_micros, model, state,
           created_at, updated_at, expires_at, owner_seen_at)
         VALUES ('swt_seen', 'user-1', 'trigger:swt_seen', 7001, 'acme/app', 501, 101, '[]', '[]', '', 1, 1,
           'model', 'active', 1, 1, ?, 1)`,
      )
      .bind(Date.now() + 86_400_000)
      .run();
    const seenAt = async () =>
      (await post.db.prepare('SELECT owner_seen_at FROM swarm_triggers').all<{ owner_seen_at: number }>()).results[0]
        ?.owner_seen_at;

    expect((await post.api('GET', '/swarm/runs', app)).status).toBe(200);
    expect(await seenAt()).toBe(1);
    const person = await post.token('swarm:manage', 'user-1', CONSOLE);
    await post.api('GET', '/swarm/runs', person);
    expect(await seenAt()).toBeGreaterThan(1);
  });

  it('names a missing GitHub App', async () => {
    const fake = await createSwarmHarness();
    const module = createSwarmModule({ runtime: fake.link.runtime });
    const h = await createGatewayHarness(on, {}, { extraModules: [module] });
    const { text: body } = payload({ at: Date.now() });
    const answer = await h.fetchApp(`https://gw.test${GITHUB_WEBHOOK_PATH}`, {
      method: 'POST',
      headers: { 'x-github-event': 'issues', 'x-hub-signature-256': await sign(body) },
      body,
    });
    expect([answer.status, await answer.json()]).toMatchObject([503, { error: 'not_configured' }]);
  });

  it('does not exist while the switch is off, and the switch needs a secret', async () => {
    const post = await gateway({ ...SWARM_ON, SWARM_GITHUB_ENABLED: 'true' });
    expect((await post('{}', {})).status).toBeGreaterThanOrEqual(401);
    const env = {
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      OAUTH_ISSUER: 'https://issuer.test',
      DATA_ENCRYPTION_KEYS: KEYRING,
      MODULES: 'gateway',
      ...on,
      SWARM_GITHUB_WEBHOOK_SECRET: 'short',
    };
    expect(() => parseConfig(env, { version: '1' })).toThrow(/SWARM_GITHUB_WEBHOOK_SECRET/);
  });
});
