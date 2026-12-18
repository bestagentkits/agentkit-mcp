import type { Client } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTokenVerifier } from '../../src/auth/verifier.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayApp } from '../../src/http-app.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { BUILTIN_SKILL_FILES } from '../../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../../src/skills/skill-provider.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { REFRESH_MIN_INTERVAL_SECONDS, REFRESH_TTL_SECONDS } from '../../src/subscriptions/refresh.js';
import { ACCOUNT_KEY, ACCOUNT_KEY_PREFIX } from '../../src/subscriptions/snapshot.js';
import { connectClient, createTestIssuer, ISSUER, RESOURCE } from '../helpers.js';

/**
 * The device-managed subscription release, end to end through the real HTTP app (REST, device API,
 * the owner's console routes and the MCP tools), over one SQLite database that outlives each app
 * build, so turning the flag off and on again is a real rollback and re-enable.
 *
 * Cast: two owners (A and B); two MCP clients (`agent-one`, `agent-two`) that both owners use; owner
 * A's laptop and desktop report one Codex account (the shared account, the same identity-salt
 * derived `accountKey` from both), A's workstation reports a second account and goes offline, and
 * owner B's device reports the same provider account id, which under B's own salt is a different
 * key. Each phase is one `it`, in order, sharing the world below. The last phase scans every
 * response, audit row and log line for the tokens, salts, account keys and raw provider ids.
 */

const ORIGIN = new URL(RESOURCE).origin;
const API = `${ORIGIN}/api/v1`;
const CONSOLE = 'console';
const QUOTA = 'subscriptions:read subscriptions:refresh subscriptions:diagnose';
const SUBSCRIPTION_SCOPES = [
  'subscriptions:read',
  'subscriptions:refresh',
  'subscriptions:diagnose',
  'subscriptions:manage',
  'subscriptions:report',
];
/** Synthetic 32-byte keyring (every byte 9); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) });
const BASE_ENV = {
  MCP_RESOURCE_URL: RESOURCE,
  OAUTH_ISSUER: ISSUER,
  AUTH_MODE: 'required',
  DEPLOY_ENV: 'test',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: KEYRING,
  CONSOLE_ENABLED: 'true',
  CONSOLE_OAUTH_CLIENT_ID: CONSOLE,
};
const ON = { ...BASE_ENV, SUBSCRIPTIONS_ENABLED: 'true' };
const OFF = BASE_ENV;

// biome-ignore lint/suspicious/noExplicitAny: an end-to-end test reads arbitrary JSON answers.
type Json = Record<string, any>;
type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Unpadded base64url of `bytes`. */
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/**
 * The collector's identity rule, exactly as ADR 0027 (device section, item 7) and the `ak
 * subscriptions` collector spec state it: `akd1_` + unpadded base64url(HMAC-SHA-256(key = the 32
 * bytes the owner's salt decodes to, message = UTF-8 of provider ‖ 0x00 ‖ provider account id)).
 */
async function accountKeyFor(salt: string, provider: string, providerAccountId: string): Promise<string> {
  const padded = salt
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(salt.length / 4) * 4, '=');
  const raw = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  expect(raw.length).toBe(32);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const message = new TextEncoder().encode(`${provider}\u0000${providerAccountId}`);
  return `${ACCOUNT_KEY_PREFIX}${base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, message)))}`;
}

/** A `subscriptions/v1` Codex snapshot with one weekly window and one five-hour window. */
function snapshot(key: string, observedAt: number, weeklyUsed: number, fiveHourUsed = 10) {
  const window = (kind: string, durationSeconds: number, used: number, resetAt: number) => ({
    kind,
    durationSeconds,
    usedPercent: used,
    remainingPercent: 100 - used,
    resetAt: new Date(resetAt).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    status: 'ok',
  });
  return JSON.stringify({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: key,
    source: { kind: 'device', integration: 'codex_usage' },
    observedAt: new Date(observedAt).toISOString(),
    status: 'ok',
    pools: [
      {
        workspace: null,
        group: 'default',
        windows: [
          window('weekly', 604_800, weeklyUsed, observedAt + 3 * 86_400_000),
          window('five_hour', 18_000, fiveHourUsed, observedAt + 3 * 3_600_000),
        ],
      },
    ],
  });
}

/** Everything the gateway answered: each response as its request path, status, headers and body. */
const transcript: string[] = [];
const pendingReads: Promise<void>[] = [];
const logLines: string[] = [];

/** One app build over the shared database, issuer and clock: what a deploy or restart is. */
async function buildApp(env: Record<string, string>, world: { db: SqlDatabase; issuer: Issuer; clock: Clock }) {
  const config = parseConfig(env, { version: '0.0.0-test' });
  const verifier = createTokenVerifier(config, world.issuer.keySet);
  const skills = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
  // Nothing in the device-managed flow may call out: a fetch here fails the test.
  const noEgress = async (input: string | URL | Request) => {
    throw new Error(`unexpected outbound request to ${new URL(input instanceof Request ? input.url : input).host}`);
  };
  const module = createGatewayModule({
    fetch: noEgress as typeof fetch,
    subscriptionProviderFetch: noEgress as typeof fetch,
    resolver: async () => ['93.184.216.34'],
    now: () => world.clock.now,
  });
  const app = createGatewayApp({
    config,
    skills,
    verifyAccessToken: verifier.verifyAccessToken,
    db: world.db,
    modules: [module],
  });
  const fetchApp: Fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const res = await app.fetch(request);
    const streaming = res.headers.get('content-type')?.includes('text/event-stream');
    // The standalone SSE stream of a GET never ends; every other answer is recorded whole.
    if (!(streaming && (init?.method ?? 'GET') === 'GET')) {
      const headers = JSON.stringify([...res.headers.entries()]);
      pendingReads.push(
        res
          .clone()
          .text()
          .then((text) => {
            transcript.push(`${path} ${res.status} ${headers} ${text}`);
          }),
      );
    }
    return res;
  };
  return fetchApp;
}

type Issuer = Awaited<ReturnType<typeof createTestIssuer>>;
type Clock = { now: number };

describe('subscriptions: device-managed release end to end', () => {
  const clock: Clock = { now: Math.floor(Date.now() / 1000) * 1000 };
  const db = openNodeSqlite();
  let issuer: Issuer;
  let app: Fetch;
  const tokens = {} as Record<
    'consoleA' | 'consoleB' | 'laptop' | 'desktop' | 'workstation' | 'deviceB' | 'oneA' | 'twoA' | 'twoB',
    string
  >;
  // Raw provider account ids exist only on the devices; built at runtime, never sent anywhere (the
  // devices send only the account key derived from them), so the leak scan does not look for them.
  const sharedProviderAccount = `acct-${crypto.randomUUID()}`;
  const secondProviderAccount = `acct-${crypto.randomUUID()}`;
  const state: Json = {};

  const world = () => ({ db, issuer, clock });
  const tick = (seconds: number) => {
    clock.now += seconds * 1000;
  };

  async function api(method: string, path: string, bearer?: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await app(`${API}${path}`, { method, headers, ...(payload === undefined ? {} : { body: payload }) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, json: (text ? JSON.parse(text) : null) as Json };
  }

  async function mcp<T>(bearer: string, use: (client: Client) => Promise<T>): Promise<T> {
    const client = await connectClient(app, bearer);
    try {
      return await use(client);
    } finally {
      await client.close();
    }
  }

  async function tool(bearer: string, name: string, args: Record<string, unknown> = {}) {
    return mcp(bearer, async (client) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { type: string; text?: string }[] | undefined)?.[0]?.text ?? '{}';
      const body = (result.structuredContent as Json | undefined) ?? (JSON.parse(text) as Json);
      return { isError: result.isError === true, body };
    });
  }

  const subscriptionTools = (bearer: string) =>
    mcp(bearer, async (client) =>
      (await client.listTools()).tools
        .map((entry) => entry.name)
        .filter((name) => name.startsWith('subscription_'))
        .sort(),
    );

  /** A device: poll its grant, and submit a snapshot at its binding's current generation. */
  const poll = (device: string, grantId: string) => api('GET', `/subscriptions/devices/grants/${grantId}`, device);
  async function submit(device: string, grantId: string, body: string, generation?: number) {
    const current = generation ?? (await poll(device, grantId)).json.binding.generation;
    return api('POST', `/subscriptions/devices/grants/${grantId}/snapshots?generation=${current}`, device, body);
  }

  beforeAll(async () => {
    issuer = await createTestIssuer();
    const sign = (sub: string, client_id: string, scope: string, grant_id: string) =>
      issuer.sign({ sub, client_id, scope, grant_id });
    // Owner consoles: manage only, through the pinned console client.
    tokens.consoleA = await sign('owner-a', CONSOLE, 'subscriptions:manage', 'console-a');
    tokens.consoleB = await sign('owner-b', CONSOLE, 'subscriptions:manage', 'console-b');
    // Device sign-ins of the `ak` CLI: subscriptions:report alone, one session per machine.
    tokens.laptop = await sign('owner-a', 'ak-cli', 'subscriptions:report', 'laptop-session');
    tokens.desktop = await sign('owner-a', 'ak-cli', 'subscriptions:report', 'desktop-session');
    tokens.workstation = await sign('owner-a', 'ak-cli', 'subscriptions:report', 'workstation-session');
    tokens.deviceB = await sign('owner-b', 'ak-cli', 'subscriptions:report', 'b-device-session');
    // Two MCP clients, used by both owners.
    tokens.oneA = await sign('owner-a', 'agent-one', `${QUOTA} subscriptions:manage`, 'one-a');
    tokens.twoA = await sign('owner-a', 'agent-two', QUOTA, 'two-a');
    tokens.twoB = await sign('owner-b', 'agent-two', QUOTA, 'two-b');
    vi.spyOn(console, 'log').mockImplementation((...args) => void logLines.push(args.map(String).join(' ')));
    vi.spyOn(console, 'info').mockImplementation((...args) => void logLines.push(args.map(String).join(' ')));
    vi.spyOn(console, 'warn').mockImplementation((...args) => void logLines.push(args.map(String).join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...args) => void logLines.push(args.map(String).join(' ')));
  });

  afterAll(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('serves nothing while SUBSCRIPTIONS_ENABLED is off, then advertises the scopes once on', async () => {
    app = await buildApp(OFF, world());
    const metadata = await (await app(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(metadata.scopes_supported).not.toContain('subscriptions:read');
    for (const [method, path, bearer] of [
      ['GET', '/subscriptions', tokens.oneA],
      ['GET', '/subscriptions/devices/identity-salt', tokens.laptop],
      ['GET', '/subscriptions/owner/accounts', tokens.consoleA],
    ] as const) {
      const res = await api(method, path, bearer);
      expect(res.status, path).toBe(404);
      expect(res.json.error, path).toBe('subscriptions_disabled');
    }
    expect(await subscriptionTools(tokens.oneA)).toEqual([]);

    app = await buildApp(ON, world());
    const on = await (await app(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(on.scopes_supported).toEqual(expect.arrayContaining(SUBSCRIPTION_SCOPES));
    // Scheduling and the gateway-managed OpenCode Go source stay off: no schedule scope or tool.
    expect(on.scopes_supported).not.toContain('subscriptions:schedule');
    expect(await subscriptionTools(tokens.oneA)).toEqual([
      'subscription_connect',
      'subscription_diagnose',
      'subscription_disconnect',
      'subscription_list',
      'subscription_refresh',
      'subscription_usage',
    ]);
  });

  it("issues one identity salt per owner, and every device derives the shared account's key from it", async () => {
    const path = '/subscriptions/devices/identity-salt';
    const laptop = await api('GET', path, tokens.laptop);
    const desktop = await api('GET', path, tokens.desktop);
    const workstation = await api('GET', path, tokens.workstation);
    const deviceB = await api('GET', path, tokens.deviceB);
    for (const res of [laptop, desktop, workstation, deviceB]) {
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(desktop.json.salt).toBe(laptop.json.salt);
    expect(workstation.json.salt).toBe(laptop.json.salt);
    expect(deviceB.json.salt).not.toBe(laptop.json.salt);
    // No other scope reads the salt: not the console, not an agent.
    expect((await api('GET', path, tokens.consoleA)).status).toBe(403);
    expect((await api('GET', path, tokens.oneA)).status).toBe(403);

    state.saltA = laptop.json.salt;
    state.saltB = deviceB.json.salt;
    state.keyLaptop = await accountKeyFor(laptop.json.salt, 'codex', sharedProviderAccount);
    state.keyDesktop = await accountKeyFor(desktop.json.salt, 'codex', sharedProviderAccount);
    state.keySecond = await accountKeyFor(workstation.json.salt, 'codex', secondProviderAccount);
    state.keyB = await accountKeyFor(deviceB.json.salt, 'codex', sharedProviderAccount);
    // The shared account: one key on both of A's machines; the same provider id is another key for B.
    expect(state.keyDesktop).toBe(state.keyLaptop);
    expect(state.keyB).not.toBe(state.keyLaptop);
    expect(state.keySecond).not.toBe(state.keyLaptop);
    for (const key of [state.keyLaptop, state.keySecond, state.keyB]) expect(key).toMatch(ACCOUNT_KEY);
  });

  it('connects each device as it pairs, and lets only its own owner decide a pairing left pending', async () => {
    const pair = async (device: string, deviceId: string, accountKey: string) => {
      const res = await api('POST', '/subscriptions/devices/pairings', device, {
        deviceId,
        provider: 'codex',
        integration: 'codex_usage',
        accountKey,
      });
      expect(res.status).toBe(201);
      // Running the device's own sign-in is the decision: connected at once, no console approval.
      expect(res.json).toMatchObject({ status: 'active', identity: true });
      expect(res.json.bindingId).toMatch(/^sb_/);
      expect(JSON.stringify(res.json)).not.toContain(accountKey);
      return res.json.id as string;
    };
    state.laptopGrant = await pair(tokens.laptop, 'laptop-1', state.keyLaptop);
    state.desktopGrant = await pair(tokens.desktop, 'desktop-1', state.keyDesktop);
    state.workstationGrant = await pair(tokens.workstation, 'workstation-1', state.keySecond);
    state.bGrant = await pair(tokens.deviceB, 'b-laptop-1', state.keyB);
    // Every connect has its durable audit record, by the device that asked.
    const connects = await db
      .prepare(
        "SELECT target, client_id, outcome FROM audit_events WHERE action = 'gateway.subscription.device.connect'",
      )
      .all<Json>();
    expect(connects.results.map((row) => row.target).sort()).toEqual(
      [state.laptopGrant, state.desktopGrant, state.workstationGrant, state.bGrant].sort(),
    );
    expect(new Set(connects.results.map((row) => `${row.client_id} ${row.outcome}`))).toEqual(
      new Set(['ak-cli success']),
    );

    // Owner A now has two Codex accounts, so a device without a stable identity cannot be matched to
    // one: its pairing stays pending until A picks the account on the console.
    const unmatched = await api('POST', '/subscriptions/devices/pairings', tokens.laptop, {
      deviceId: 'laptop-2',
      provider: 'codex',
      integration: 'codex_usage',
      accountKey: null,
    });
    expect(unmatched.status).toBe(201);
    expect(unmatched.json).toMatchObject({ status: 'pending', identity: false, bindingId: null });
    state.pendingGrant = unmatched.json.id as string;

    const decide = (bearer: string, id: string, approve = true) =>
      api('POST', `/subscriptions/devices/pairings/${id}/decision`, bearer, { approve });
    // Neither the device, an agent nor the other owner's console decides a pairing.
    expect((await decide(tokens.laptop, state.pendingGrant)).json.error).toBe('insufficient_scope');
    expect((await decide(tokens.oneA, state.pendingGrant)).json.error).toBe('separation_of_duties');
    const foreign = await decide(tokens.consoleB, state.pendingGrant);
    expect(foreign.status).toBe(404);
    expect((await api('GET', `/subscriptions/devices/pairings/${state.pendingGrant}`, tokens.consoleB)).status).toBe(
      404,
    );
    // Undecided: the device cannot write yet.
    const early = await submit(tokens.laptop, state.pendingGrant, snapshot(state.keyLaptop, clock.now, 1), 1);
    expect(early.json.error).toBe('device_grant_inactive');
    // The owner's console needs the account, then decides once (denied here: the world stays as is).
    expect((await decide(tokens.consoleA, state.pendingGrant)).json.error).toBe('account_required');
    expect((await decide(tokens.consoleA, state.pendingGrant, false)).json.status).toBe('denied');
    expect((await decide(tokens.consoleA, state.pendingGrant, false)).status).toBe(409);
    // A connected pairing is decided already.
    expect((await decide(tokens.consoleA, state.laptopGrant)).status).toBe(409);
  });

  it('ingests snapshots and counts the shared account once across both devices', async () => {
    const t = clock.now;
    expect((await submit(tokens.laptop, state.laptopGrant, snapshot(state.keyLaptop, t - 2000, 30))).status).toBe(200);
    expect((await submit(tokens.desktop, state.desktopGrant, snapshot(state.keyDesktop, t - 1000, 35))).status).toBe(
      200,
    );
    expect(
      (await submit(tokens.workstation, state.workstationGrant, snapshot(state.keySecond, t - 1000, 80, 90))).status,
    ).toBe(200);
    expect((await submit(tokens.deviceB, state.bGrant, snapshot(state.keyB, t - 1000, 5))).status).toBe(200);
    // A device can only write its own identity into its binding.
    tick(6);
    const wrong = await submit(tokens.laptop, state.laptopGrant, snapshot(state.keySecond, clock.now - 500, 1));
    expect(wrong.status).toBe(409);
    expect(wrong.json.error).toBe('identity_mismatch');

    const accounts = await api('GET', '/subscriptions/owner/accounts', tokens.consoleA);
    expect(accounts.status).toBe(200);
    expect(accounts.json.accounts).toHaveLength(2);
    const laptopStatus = await poll(tokens.laptop, state.laptopGrant);
    const workstationStatus = await poll(tokens.workstation, state.workstationGrant);
    const shared = (await api('GET', '/subscriptions/owner/bindings', tokens.consoleA)).json.bindings.find(
      (binding: Json) => binding.id === laptopStatus.json.binding.id,
    );
    state.sharedAccount = shared.accountId as string;
    state.secondAccount = (await api('GET', '/subscriptions/owner/bindings', tokens.consoleA)).json.bindings.find(
      (binding: Json) => binding.id === workstationStatus.json.binding.id,
    ).accountId as string;
    expect(state.secondAccount).not.toBe(state.sharedAccount);

    const view = await api('GET', `/subscriptions/owner/accounts/${state.sharedAccount}`, tokens.consoleA);
    expect(view.json.bindings.map((binding: Json) => binding.deviceId).sort()).toEqual(['desktop-1', 'laptop-1']);
    const pool = view.json.usage.pools[0];
    expect(pool.reporters).toBe(2);
    // The newest observation wins: the desktop's.
    expect(pool.windows.find((window: Json) => window.kind === 'weekly')).toMatchObject({
      remainingPercent: 65,
      freshness: 'fresh',
      provenance: { sourceKind: 'device', integration: 'codex_usage' },
    });

    // Owner B has exactly its own account, and A's ids do not exist for B.
    const accountsB = await api('GET', '/subscriptions/owner/accounts', tokens.consoleB);
    expect(accountsB.json.accounts).toHaveLength(1);
    state.accountB = accountsB.json.accounts[0].id as string;
    expect(state.accountB).not.toBe(state.sharedAccount);
    const peek = await api('GET', `/subscriptions/owner/accounts/${state.sharedAccount}`, tokens.consoleB);
    expect(peek.status).toBe(404);
  });

  it('grants a client only what the owner approves on the console', async () => {
    // Before consent, a client sees nothing.
    expect((await tool(tokens.oneA, 'subscription_list')).body.accounts).toEqual([]);
    const asked = await tool(tokens.oneA, 'subscription_connect', {
      provider: 'codex',
      access: ['read', 'refresh', 'diagnose'],
    });
    expect(asked.isError).toBe(false);
    const oneIntent = asked.body.intent.id as string;
    expect(asked.body.confirmationUrl).toBe(`${ORIGIN}/console/subscriptions/intents/${oneIntent}`);

    // The asking client cannot decide its own request, and owner B cannot see it.
    const self = await api('POST', `/subscriptions/owner/intents/${oneIntent}/decision`, tokens.oneA, {
      approve: true,
      accountId: state.sharedAccount,
    });
    expect(self.json.error).toBe('separation_of_duties');
    expect((await api('GET', `/subscriptions/owner/intents/${oneIntent}`, tokens.consoleB)).status).toBe(404);
    // Owner A reviews it with the accounts to choose from, and approves the shared account.
    const review = await api('GET', `/subscriptions/owner/intents/${oneIntent}`, tokens.consoleA);
    expect(review.json.candidates.map((account: Json) => account.id).sort()).toEqual(
      [state.sharedAccount, state.secondAccount].sort(),
    );
    const approved = await api('POST', `/subscriptions/owner/intents/${oneIntent}/decision`, tokens.consoleA, {
      approve: true,
      accountId: state.sharedAccount,
    });
    expect(approved.status).toBe(200);
    expect(approved.json.grants.map((grant: Json) => grant.access).sort()).toEqual(['diagnose', 'read', 'refresh']);
    expect((await tool(tokens.oneA, 'subscription_connect', { intentId: oneIntent })).body).toMatchObject({
      intent: { status: 'approved', accountId: state.sharedAccount },
      confirmationUrl: null,
    });

    // agent-two asks over REST; a denial grants nothing, a later approval grants read and refresh.
    const denied = await api('POST', '/subscriptions/intents', tokens.twoA, {
      provider: 'codex',
      accountId: state.secondAccount,
      access: ['read', 'refresh'],
    });
    expect(denied.status).toBe(201);
    await api('POST', `/subscriptions/owner/intents/${denied.json.intent.id}/decision`, tokens.consoleA, {
      approve: false,
    });
    expect((await api('GET', '/subscriptions', tokens.twoA)).json.accounts).toEqual([]);
    tick(61); // a fresh minute of the owner's api_mutation budget
    const again = await api('POST', '/subscriptions/intents', tokens.twoA, {
      provider: 'codex',
      accountId: state.secondAccount,
      access: ['read', 'refresh'],
    });
    const decided = await api(
      'POST',
      `/subscriptions/owner/intents/${again.json.intent.id}/decision`,
      tokens.consoleA,
      {
        approve: true,
      },
    );
    expect(decided.status).toBe(200);
    expect((await api('GET', `/subscriptions/intents/${again.json.intent.id}`, tokens.twoA)).json.intent.status).toBe(
      'approved',
    );
    // A replay of the same decision grants nothing more.
    const replay = await api('POST', `/subscriptions/owner/intents/${again.json.intent.id}/decision`, tokens.consoleA, {
      approve: true,
    });
    expect(replay.json.error).toBe('already_decided');

    // Owner B grants the same client id (agent-two) its own account, in B's own console.
    const askedB = await tool(tokens.twoB, 'subscription_connect', { provider: 'codex', accountId: state.accountB });
    const approvedB = await api(
      'POST',
      `/subscriptions/owner/intents/${askedB.body.intent.id}/decision`,
      tokens.consoleB,
      { approve: true },
    );
    expect(approvedB.status).toBe(200);
  });

  it('answers usage, list and diagnosis through MCP and REST, each owner and client seeing only its grants', async () => {
    const list = await tool(tokens.oneA, 'subscription_list');
    expect(list.body.accounts.map((account: Json) => account.id)).toEqual([state.sharedAccount]);
    expect((await api('GET', '/subscriptions', tokens.oneA)).json.accounts).toEqual(list.body.accounts);

    const usage = await tool(tokens.oneA, 'subscription_usage', { accountIds: [state.sharedAccount] });
    expect(usage.isError).toBe(false);
    const pool = usage.body.accounts[0].pools[0];
    expect(pool).toMatchObject({ group: 'default', reporters: 2 });
    expect(pool.windows.map((window: Json) => [window.kind, window.remainingPercent, window.freshness])).toEqual(
      expect.arrayContaining([
        ['weekly', 65, 'fresh'],
        ['five_hour', 90, 'fresh'],
      ]),
    );
    const rest = await api('GET', `/subscriptions/usage?accountIds=${state.sharedAccount}`, tokens.oneA);
    expect(rest.json.accounts).toEqual(usage.body.accounts);

    const diagnosis = await tool(tokens.oneA, 'subscription_diagnose', { accountId: state.sharedAccount });
    expect(diagnosis.body.bindings).toHaveLength(2);
    expect(diagnosis.body.bindings.every((binding: Json) => binding.status === 'linked')).toBe(true);
    expect((await api('GET', `/subscriptions/${state.sharedAccount}/diagnosis`, tokens.oneA)).status).toBe(200);

    // agent-two of owner A reads only the second account; it cannot diagnose (no grant).
    expect((await tool(tokens.twoA, 'subscription_list')).body.accounts.map((a: Json) => a.id)).toEqual([
      state.secondAccount,
    ]);
    const crossClient = await tool(tokens.twoA, 'subscription_usage', {
      accountIds: [state.sharedAccount, state.secondAccount],
    });
    expect(crossClient.body.accounts.map((entry: Json) => entry.account.id)).toEqual([state.secondAccount]);
    expect(crossClient.body.errors).toEqual([
      expect.objectContaining({ accountId: state.sharedAccount, error: 'not_found' }),
    ]);
    expect((await tool(tokens.twoA, 'subscription_diagnose', { accountId: state.secondAccount })).body.error.code).toBe(
      'not_found',
    );

    // The same client id under owner B sees only B's account; A's ids read as not_found, the same as a missing id.
    expect((await tool(tokens.twoB, 'subscription_list')).body.accounts.map((a: Json) => a.id)).toEqual([
      state.accountB,
    ]);
    const crossOwner = await tool(tokens.twoB, 'subscription_usage', {
      accountIds: [state.secondAccount, 'sa_missing'],
    });
    expect(crossOwner.body.accounts).toEqual([]);
    // Another owner's account and a missing id answer exactly the same refusal.
    const [theirs, missing] = crossOwner.body.errors as Json[];
    expect(theirs).toEqual({ ...missing, accountId: state.secondAccount });
    expect(theirs?.error).toBe('not_found');
    const restCross = await api('GET', `/subscriptions/${state.secondAccount}/diagnosis`, tokens.twoB);
    expect(restCross.status).toBe(404);
  });

  it('coalesces refresh requests, lets the online device answer and reports the offline one', async () => {
    tick(61);
    // Both of A's shared-account devices are online (they polled within 180 s).
    await poll(tokens.laptop, state.laptopGrant);
    await poll(tokens.desktop, state.desktopGrant);
    const first = await tool(tokens.oneA, 'subscription_refresh', { accountIds: [state.sharedAccount] });
    expect(first.body.results).toEqual([{ accountId: state.sharedAccount, status: 'requested' }]);
    const coalescedTool = await tool(tokens.oneA, 'subscription_refresh', { accountIds: [state.sharedAccount] });
    expect(coalescedTool.body.results[0]).toMatchObject({ status: 'coalesced' });
    const coalescedRest = await api('POST', '/subscriptions/refresh', tokens.oneA, {
      accountIds: [state.sharedAccount],
    });
    expect(coalescedRest.json.results[0]).toMatchObject({ status: 'coalesced' });
    // Only one request row for the account, however often it was asked.
    const rows = await db
      .prepare('SELECT COUNT(*) AS n FROM subscription_refresh_requests WHERE owner = ? AND account_id = ?')
      .bind('owner-a', state.sharedAccount)
      .first<{ n: number }>();
    expect(rows?.n).toBe(1);

    // The device sees the open request when it polls, answers with a snapshot, and it is fulfilled.
    const polled = await poll(tokens.laptop, state.laptopGrant);
    expect(polled.json.refresh).not.toBeNull();
    tick(6); // past the per-grant pacing
    const answered = await submit(tokens.laptop, state.laptopGrant, snapshot(state.keyLaptop, clock.now - 500, 50));
    expect(answered.json).toMatchObject({ accepted: true, duplicate: false });
    expect((await poll(tokens.laptop, state.laptopGrant)).json.refresh).toBeNull();
    const usage = await tool(tokens.oneA, 'subscription_usage', { accountIds: [state.sharedAccount] });
    const weekly = usage.body.accounts[0].pools[0].windows.find((window: Json) => window.kind === 'weekly');
    expect(weekly).toMatchObject({ remainingPercent: 50, freshness: 'fresh' });
    // Within the minimum interval a new ask answers the fulfilled request.
    const soon = await tool(tokens.oneA, 'subscription_refresh', { accountIds: [state.sharedAccount] });
    expect(soon.body.results[0]).toMatchObject({ status: 'coalesced' });

    // The workstation stopped polling: past the online window its account answers offline, and its
    // figures read as stale rather than vanishing.
    tick(11 * 60);
    const offline = await api('POST', '/subscriptions/refresh', tokens.twoA, { accountIds: [state.secondAccount] });
    expect(offline.json.results).toEqual([
      { accountId: state.secondAccount, status: 'offline', retryAfterSeconds: expect.any(Number) },
    ]);
    const stale = await tool(tokens.twoA, 'subscription_usage', { accountIds: [state.secondAccount] });
    const staleWeekly = stale.body.accounts[0].pools[0].windows.find((window: Json) => window.kind === 'weekly');
    expect(staleWeekly).toMatchObject({ remainingPercent: 20, freshness: 'stale' });
    // After the request closes unanswered, the backoff answers rate_limited.
    tick(REFRESH_TTL_SECONDS + 1);
    const limited = await tool(tokens.twoA, 'subscription_refresh', { accountIds: [state.secondAccount] });
    expect(limited.body.results[0]).toMatchObject({ status: 'rate_limited' });
    expect(limited.body.results[0].retryAfterSeconds).toBeLessThanOrEqual(REFRESH_MIN_INTERVAL_SECONDS);
    // A read never refreshes: the workstation still has nothing to answer and wrote nothing.
    expect((await poll(tokens.workstation, state.workstationGrant)).json.binding.lastStatus).toBe('ok');
  });

  it('revokes one grant, one client and one device without touching anything else', async () => {
    tick(61);
    // Grant revocation: agent-two's refresh grant on the second account; its read grant stays.
    const grants = (await api('GET', '/subscriptions/owner/grants', tokens.consoleA)).json.grants as Json[];
    const refreshGrant = grants.find((grant) => grant.clientId === 'agent-two' && grant.access === 'refresh');
    expect(
      (await api('POST', `/subscriptions/owner/grants/${refreshGrant?.id}/revoke`, tokens.consoleA, {})).status,
    ).toBe(200);
    const afterGrant = await tool(tokens.twoA, 'subscription_refresh', { accountIds: [state.secondAccount] });
    expect(afterGrant.body.errors[0]).toMatchObject({ accountId: state.secondAccount, error: 'not_found' });
    expect((await tool(tokens.twoA, 'subscription_list')).body.accounts).toHaveLength(1);
    // Owner B cannot revoke owner A's grant: not found, identical to a missing id.
    const readGrant = grants.find((grant) => grant.clientId === 'agent-two' && grant.access === 'read');
    expect((await api('POST', `/subscriptions/owner/grants/${readGrant?.id}/revoke`, tokens.consoleB, {})).status).toBe(
      404,
    );

    // Client revocation: every grant of agent-two for owner A; owner B's agent-two keeps its grant.
    const revoked = await api('POST', '/subscriptions/owner/clients/revoke', tokens.consoleA, {
      clientId: 'agent-two',
    });
    expect(revoked.json.revoked).toBe(1);
    expect((await tool(tokens.twoA, 'subscription_list')).body.accounts).toEqual([]);
    expect((await tool(tokens.twoB, 'subscription_list')).body.accounts.map((a: Json) => a.id)).toEqual([
      state.accountB,
    ]);
    expect((await tool(tokens.oneA, 'subscription_list')).body.accounts.map((a: Json) => a.id)).toEqual([
      state.sharedAccount,
    ]);

    // Device disconnect: the desktop gives itself up; its late write at the old generation is refused,
    // the laptop keeps reporting and the shared account now counts one reporter.
    const before = (await poll(tokens.desktop, state.desktopGrant)).json.binding.generation as number;
    expect((await api('DELETE', `/subscriptions/devices/grants/${state.desktopGrant}`, tokens.desktop)).status).toBe(
      204,
    );
    const late = await submit(
      tokens.desktop,
      state.desktopGrant,
      snapshot(state.keyDesktop, clock.now - 100, 99),
      before,
    );
    expect(late.status).toBe(403);
    expect(late.json.error).toBe('device_grant_inactive');
    const usage = await tool(tokens.oneA, 'subscription_usage', { accountIds: [state.sharedAccount] });
    expect(usage.body.accounts[0].pools[0].reporters).toBe(1);
    const diagnosis = await tool(tokens.oneA, 'subscription_diagnose', { accountId: state.sharedAccount });
    expect(diagnosis.body.bindings.map((binding: Json) => [binding.deviceId, binding.status])).toEqual([
      ['laptop-1', 'linked'],
    ]);
    // The owner still sees the desktop's binding, linked to no account and pending: the device gave
    // it up itself, which is not the owner's unlink, so connecting it again needs no decision.
    const bindings = (await api('GET', '/subscriptions/owner/bindings', tokens.consoleA)).json.bindings as Json[];
    expect(bindings.find((binding) => binding.deviceId === 'desktop-1')).toMatchObject({
      status: 'pending',
      accountId: null,
    });
  });

  it('disconnects an account only after the owner approves, and refuses the device writes that follow', async () => {
    tick(61);
    const asked = await tool(tokens.oneA, 'subscription_disconnect', { accountId: state.sharedAccount });
    expect(asked.body.intent).toMatchObject({ kind: 'disconnect', status: 'pending', accountId: state.sharedAccount });
    const intentId = asked.body.intent.id as string;
    // Still readable until decided; another owner's console cannot decide it.
    expect((await tool(tokens.oneA, 'subscription_list')).body.accounts).toHaveLength(1);
    expect(
      (await api('POST', `/subscriptions/owner/intents/${intentId}/decision`, tokens.consoleB, { approve: true }))
        .status,
    ).toBe(404);

    const decided = await api('POST', `/subscriptions/owner/intents/${intentId}/decision`, tokens.consoleA, {
      approve: true,
    });
    expect(decided.json).toMatchObject({ deleted: true, grants: [], continueUrl: null });
    expect((await tool(tokens.oneA, 'subscription_disconnect', { intentId })).body.intent.status).toBe('approved');
    expect((await tool(tokens.oneA, 'subscription_list')).body.accounts).toEqual([]);
    expect((await api('GET', `/subscriptions/owner/accounts/${state.sharedAccount}`, tokens.consoleA)).status).toBe(
      404,
    );
    const remaining = await api('GET', '/subscriptions/owner/accounts', tokens.consoleA);
    expect(remaining.json.accounts.map((account: Json) => account.id)).toEqual([state.secondAccount]);
    // The laptop's binding was unlinked with the account: its next snapshot is refused.
    tick(6);
    const after = await submit(tokens.laptop, state.laptopGrant, snapshot(state.keyLaptop, clock.now - 100, 60));
    expect(after.status).toBe(409);
    expect(after.json.error).toBe('device_not_linked');
    // Owner B's account is untouched.
    expect((await api('GET', '/subscriptions/owner/accounts', tokens.consoleB)).json.accounts).toHaveLength(1);
  });

  it('rolls back with the flag off (404 everywhere, data kept) and restores on re-enable', async () => {
    app = await buildApp(OFF, world());
    for (const [method, path, bearer] of [
      ['GET', '/subscriptions', tokens.twoB],
      ['GET', `/subscriptions/usage?accountIds=${state.accountB}`, tokens.twoB],
      ['POST', '/subscriptions/refresh', tokens.twoB],
      ['POST', '/subscriptions/intents', tokens.twoB],
      ['GET', '/subscriptions/devices/identity-salt', tokens.deviceB],
      ['GET', `/subscriptions/devices/grants/${state.bGrant}`, tokens.deviceB],
      ['POST', `/subscriptions/devices/grants/${state.bGrant}/snapshots?generation=1`, tokens.deviceB],
      ['GET', '/subscriptions/owner/accounts', tokens.consoleB],
      ['POST', '/subscriptions/owner/clients/revoke', tokens.consoleB],
      ['GET', '/subscriptions', undefined],
    ] as const) {
      const res = await api(method, path, bearer, method === 'POST' ? {} : undefined);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.json.error, `${method} ${path}`).toBe('subscriptions_disabled');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(await subscriptionTools(tokens.twoB)).toEqual([]);
    const metadata = await (await app(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json();
    for (const scope of SUBSCRIPTION_SCOPES) expect(metadata.scopes_supported).not.toContain(scope);

    app = await buildApp(ON, world());
    expect((await tool(tokens.twoB, 'subscription_list')).body.accounts.map((a: Json) => a.id)).toEqual([
      state.accountB,
    ]);
    expect((await api('GET', '/subscriptions/owner/accounts', tokens.consoleA)).json.accounts).toHaveLength(1);
    const salt = await api('GET', '/subscriptions/devices/identity-salt', tokens.deviceB);
    expect(salt.json.salt).toBe(state.saltB);
    tick(6);
    const resumed = await submit(tokens.deviceB, state.bGrant, snapshot(state.keyB, clock.now - 100, 7));
    expect(resumed.json).toMatchObject({ accepted: true });
  });

  it('leaks no token, salt or account key into any answer, audit row or log line', async () => {
    await Promise.all(pendingReads);
    const audit = await db.prepare('SELECT * FROM audit_events').all<Record<string, unknown>>();
    expect(audit.results.length).toBeGreaterThan(20);
    const auditText = JSON.stringify(audit.results);
    const answers = transcript.join('\n');
    const logs = logLines.join('\n');
    expect(transcript.length).toBeGreaterThan(100);

    const secrets: [string, string, boolean][] = [
      ...Object.entries(tokens).map(([name, value]) => [`token ${name}`, value, true] as [string, string, boolean]),
      // The salt is answered only to the owner's devices by the salt route itself.
      ['salt A', state.saltA, false],
      ['salt B', state.saltB, false],
      ['shared account key', state.keyLaptop, true],
      ['second account key', state.keySecond, true],
      ['owner B account key', state.keyB, true],
    ];
    for (const [name, value, neverAnswered] of secrets) {
      expect(auditText.includes(value), `${name} in audit`).toBe(false);
      expect(logs.includes(value), `${name} in logs`).toBe(false);
      if (neverAnswered) expect(answers.includes(value), `${name} in an answer`).toBe(false);
    }
    // Each salt appears only in identity-salt answers, never in any other answer.
    const saltAnswers = transcript.filter((entry) => entry.includes(state.saltA) || entry.includes(state.saltB));
    expect(saltAnswers.length).toBeGreaterThan(0);
    for (const entry of saltAnswers) expect(entry).toMatch(/"accountKeyPrefix":"akd1_"/);
    // Every subscription answer is uncacheable.
    const subscriptionAnswers = transcript.filter((entry) => entry.startsWith('/api/v1/subscriptions'));
    expect(subscriptionAnswers.length).toBeGreaterThan(50);
    for (const entry of subscriptionAnswers) {
      const [path, status, headers] = entry.split(' ', 3);
      expect(headers, `${path} ${status}`).toContain('["cache-control","no-store"]');
    }
  });
});
