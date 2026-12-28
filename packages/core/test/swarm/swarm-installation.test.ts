import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { createSwarmModule } from '../../src/modules/swarm/index.js';
import { GITHUB_WEBHOOK_PATH } from '../../src/swarm/triggers/route.js';
import { createGatewayHarness, KEYRING } from '../gateway/gateway-harness.js';
import { createGitHubFake } from './github-fake.js';
import { CONSOLE, createSwarmHarness, SWARM_ON } from './swarm-harness.js';

const SECRET = crypto.randomUUID();
const ON = { ...SWARM_ON, SWARM_GITHUB_ENABLED: 'true', SWARM_GITHUB_WEBHOOK_SECRET: SECRET };
const BASE = { profile: 'coding', goal: 'Fix the login', repository: { repository: 'acme/app' } };
const RULE = { repository: 'acme/app', perRunMicros: 500000, perDayMicros: 1000000, activate: true };
const PRIVATE = 'the name is private';

async function sign(text: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
  return `sha256=${Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function harness(triggers = false) {
  const { link, clock, later } = await createSwarmHarness([{ do: 'hang' }]);
  const github = createGitHubFake();
  const module = createSwarmModule({ runtime: link.runtime, github: github.connector, now: () => clock.now });
  const { api, token, db, fetchApp } = await createGatewayHarness(
    { ...ON, SWARM_GITHUB_TRIGGERS_ENABLED: String(triggers) },
    {},
    { extraModules: [module] },
  );
  const connect = async (who = 'user-1') => {
    const owner = await token('swarm:manage swarm:read', who, CONSOLE);
    const agent = await token('swarm:run swarm:read', who);
    const { url } = (await api('POST', '/swarm/github/connect', owner, {})).json;
    expect((await api('POST', '/swarm/github/complete', owner, github.signIn(url, 101))).status).toBe(200);
    const start = async (key = 'fix', work: object = BASE) =>
      (await api('POST', '/swarm/runs', agent, { ...work, idempotencyKey: key })).json;
    const status = async (id: string) => (await api('GET', `/swarm/runs/${id}`, agent)).json;
    return { owner, agent, start, status };
  };
  const delivery = (action = 'suspend', ids = [7001], at = clock.now, id = 501) =>
    JSON.stringify({
      action,
      installation: {
        id,
        app_id: 22,
        account: { id: 77, login: PRIVATE },
        suspended_at: action === 'suspend' ? new Date(at).toISOString() : null,
        updated_at: new Date(at).toISOString(),
      },
      ...(action === 'removed' && { repositories_removed: ids.map((id) => ({ id, full_name: PRIVATE })) }),
    });
  const post = async (text: string, event = 'installation', signed = text) => {
    const response = await fetchApp(`https://gw.test${GITHUB_WEBHOOK_PATH}`, {
      method: 'POST',
      body: text,
      headers: { 'x-github-event': event, 'x-hub-signature-256': await sign(signed) },
    });
    return [response.status, await response.json()];
  };
  const rows = async (sql: string) => (await db.prepare(sql).all()).results;
  return { api, github, link, clock, later, delivery, post, connect, rows, ...(await connect()) };
}

const received = [202, { outcome: 'received' }];

describe('GitHub App access losses', () => {
  it.each(['suspend', 'deleted'])(
    'ends a run on %s even with issue triggers off, without disconnecting the person',
    async (action) => {
      const h = await harness();
      const { run } = await h.start();
      expect(run.state).toBe('active');
      const text = h.delivery(action);
      expect(await h.post(text)).toEqual(received);
      expect((await h.status(run.runId)).cancelRequested).toBe(true);
      await h.later(60_000);
      expect(await h.status(run.runId)).toMatchObject({ state: 'cancelled', reason: { code: 'access_revoked' } });
      expect((await h.api('GET', '/swarm/github', h.owner)).json.account.login).toBe('octo-ann');
      expect((await h.api('POST', '/swarm/triggers', h.owner, RULE)).status).toBe(404);
      expect(h.link.state.submitted).toHaveLength(1);
      const records = await h.rows("SELECT detail FROM audit_events WHERE action='swarm.github.access_lost'");
      expect(records).toHaveLength(1);
      expect(JSON.stringify([...records, ...(await h.rows('SELECT * FROM swarm_trigger_deliveries'))])).not.toContain(
        PRIVATE,
      );
    },
  );

  it('honours the signature and signed shape, and starts nothing on a grant or an issue', async () => {
    const h = await harness();
    const { run } = await h.start();
    const text = h.delivery();
    expect((await h.post(`${text} `, 'installation', text))[0]).toBe(401);
    expect((await h.post(JSON.stringify({ action: 'deleted', installation: { id: 501 }, issue: { id: 42 } })))[0]).toBe(
      400,
    );
    expect((await h.post(h.delivery('removed', []), 'installation_repositories'))[0]).toBe(400);
    expect(await h.post(h.delivery('unsuspend'))).toEqual([202, { outcome: 'ignored', reason: 'unsupported_action' }]);
    const issue = JSON.stringify({
      action: 'labeled',
      installation: { id: 501 },
      sender: { type: 'User', login: 'octo-ann', id: 101 },
      repository: { id: 7001 },
      issue: { number: 12, state: 'open', updated_at: new Date(h.clock.now).toISOString() },
      label: { name: 'ai-handle' },
    });
    expect(await h.post(issue, 'issues')).toEqual([202, { outcome: 'ignored', reason: 'trigger_off' }]);
    expect(await h.post(h.delivery('deleted', [], h.clock.now, 502))).toEqual(received);
    expect((await h.status(run.runId)).state).toBe('active');
    expect(h.link.state.submitted).toHaveLength(1);
  });

  it('stops only removed repositories across owners, with one audit record and no effect on a new grant', async () => {
    const h = await harness(true);
    const other = await h.connect('user-2');
    const third = await h.connect('user-3');
    h.github.repositories.push({ ...h.github.app, id: 7003, name: 'acme/other' });
    const rule = (await h.api('POST', '/swarm/triggers', h.owner, RULE)).json.trigger;
    expect(rule.state).toBe('active');
    const { run } = await h.start();
    const related = await other.start();
    const untouched = await third.start('other', { ...BASE, repository: { repository: 'acme/other' } });
    const text = h.delivery('removed', [7010, 7001]);
    const remove = () => h.post(text, 'installation_repositories');
    expect(await Promise.all([remove(), remove()])).toEqual([received, received]);
    await h.later(60_000);
    expect((await h.status(run.runId)).state).toBe('cancelled');
    expect((await other.status(related.run.runId)).state).toBe('cancelled');
    expect((await third.status(untouched.run.runId)).state).toBe('active');
    expect(await h.rows('SELECT state FROM swarm_triggers')).toEqual([{ state: 'revoked' }]);
    h.clock.now += 2000;
    const again = await h.start('again');
    expect(again.status).toBe('started');
    expect(await remove()).toEqual(received);
    expect((await h.status(again.run.runId)).state).toBe('active');
    expect(await h.rows("SELECT id FROM audit_events WHERE action='swarm.github.access_lost'")).toHaveLength(1);
  });

  it('rechecks each grant when all repositories become a selection with an empty removal list', async () => {
    const h = await harness();
    const other = await h.connect('user-2');
    h.github.repositories.push({ ...h.github.app, id: 7003, name: 'acme/other', push: new Set([101]) });
    const { run } = await h.start();
    const kept = await other.start('other', { ...BASE, repository: { repository: 'acme/other' } });
    h.github.app.push.clear();
    const change = { ...JSON.parse(h.delivery('removed', [])), repository_selection: 'selected' };
    expect(await h.post(JSON.stringify(change), 'installation_repositories')).toEqual(received);
    await h.later(60_000);
    expect((await h.status(run.runId)).state).toBe('cancelled');
    expect((await other.status(kept.run.runId)).state).toBe('active');
  });

  it.each(['suspend', 'removed'])(
    'a delayed %s revokes an older rule but keeps a confirmed new run on the same repository',
    async (action) => {
      const h = await harness(true);
      expect((await h.api('POST', '/swarm/triggers', h.owner, RULE)).json.trigger.state).toBe('active');
      h.clock.now += 2000;
      const delayed = h.delivery(action);
      h.clock.now += 2000;
      const { run } = await h.start();
      expect(await h.post(delayed, action === 'suspend' ? 'installation' : 'installation_repositories')).toEqual(
        received,
      );
      expect(await h.rows('SELECT state FROM swarm_triggers')).toEqual([{ state: 'revoked' }]);
      expect((await h.status(run.runId)).cancelRequested).toBe(false);
    },
  );

  it('rechecks a grant created from a stale answer just before the loss arrives', async () => {
    const h = await harness();
    const delayed = h.delivery();
    const resolve = h.github.connector.resolve;
    vi.spyOn(h.github.connector, 'resolve').mockImplementationOnce(async (request) => {
      const stale = await resolve(request);
      h.github.app.push.clear();
      h.clock.now += 2000;
      return stale;
    });
    const { run } = await h.start();
    expect(await h.post(delayed)).toEqual(received);
    expect((await h.status(run.runId)).cancelRequested).toBe(true);
  });

  it('voids both waiting and approved requests while keeping research', async () => {
    const h = await harness();
    expect((await h.api('POST', '/swarm/limits/lower', h.owner, { perRunMicros: 500000 })).status).toBe(200);
    const ask = (key: string) => h.start(key, { ...BASE, capMicros: 700000 });
    const { approval } = await ask('yes');
    expect(
      (await h.api('POST', `/swarm/approvals/${approval.approvalId}/decision`, h.owner, { decision: 'approved' }))
        .status,
    ).toBe(200);
    expect((await ask('wait')).status).toBe('approval_required');
    const { run } = await h.start('read', { goal: 'Read this' });
    await h.post(h.delivery());
    expect(await h.rows('SELECT state FROM swarm_approvals')).toEqual([{ state: 'denied' }, { state: 'denied' }]);
    expect((await h.status(run.runId)).state).toBe('active');
    expect((await ask('yes')).error).toBe('approval_denied');
  });

  it('records a stop during a runtime outage and honours it on reconnect', async () => {
    const h = await harness();
    const { run } = await h.start();
    h.link.state.down = 'before';
    expect(await h.post(h.delivery())).toEqual(received);
    expect(await h.rows('SELECT ending FROM swarm_runs')).toEqual([{ ending: 'revoke' }]);
    h.link.state.down = null;
    expect((await h.status(run.runId)).cancelRequested).toBe(true);
    await h.later(60_000);
    expect((await h.status(run.runId)).state).toBe('cancelled');
  });

  it.each(['run', 'approval', 'rule'])('a %s racing a loss cannot use a stale answer from GitHub', async (kind) => {
    const h = await harness(true);
    if (kind === 'approval') await h.api('POST', '/swarm/limits/lower', h.owner, { perRunMicros: 500000 });
    const resolve = h.github.connector.resolve;
    vi.spyOn(h.github.connector, 'resolve').mockImplementationOnce(async (request) => {
      const answer = await resolve(request);
      await h.post(h.delivery('removed'), 'installation_repositories');
      return answer;
    });
    const reply =
      kind === 'rule'
        ? (await h.api('POST', '/swarm/triggers', h.owner, RULE)).json
        : await h.start('fix', { ...BASE, capMicros: 700000 });
    expect(reply.error).toBe('repository_not_allowed');
    for (const table of ['swarm_runs', 'swarm_approvals', 'swarm_triggers'])
      expect(await h.rows(`SELECT state FROM ${table}`)).toEqual([]);
    expect(h.link.state.submitted).toEqual([]);
  });

  it('keeps the webhook secret out of settings dumps and rejects a short one even with triggers off', () => {
    const env = {
      ...ON,
      MODULES: 'gateway',
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      OAUTH_ISSUER: 'https://issuer.test',
      DATA_ENCRYPTION_KEYS: KEYRING,
    };
    const config = parseConfig(env, { version: '1' });
    expect(JSON.stringify(config)).not.toContain(SECRET);
    expect(() => parseConfig({ ...env, SWARM_GITHUB_WEBHOOK_SECRET: 'short' }, { version: '1' })).toThrow(
      /SWARM_GITHUB_WEBHOOK_SECRET/,
    );
  });
});
