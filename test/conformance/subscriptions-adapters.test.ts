import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { startNodeServer } from '@agentkit-mcp/node';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import worker, { type Env } from '../../apps/worker/src/index.js';
import { type AdapterFetch, type AdapterInstance, KEYRING, RESOURCE } from './conformance-suite.js';
import { startTestIssuer, type TestIssuer } from './test-issuer.js';

/**
 * The device-managed subscription flow on both runtimes, hosted (the Worker fetch handler, with
 * `node:sqlite` standing in for D1) and self-hosted (the Node server over real HTTP and a SQLite
 * file), with each adapter's production token verifier against a JWKS served over loopback. Each
 * adapter keeps its storage across restarts, so turning `SUBSCRIPTIONS_ENABLED` off and on is the
 * documented rollback. The clock-dependent parts (refresh backoff, staleness, pacing) are covered
 * in `packages/core/test/e2e/subscriptions-device-managed.test.ts`.
 */

const ORIGIN = new URL(RESOURCE).origin;
const API = `${ORIGIN}/api/v1`;
const CONSOLE = 'console';
const QUOTA = 'subscriptions:read subscriptions:refresh subscriptions:diagnose';

/** An adapter whose storage outlives each start, so a restart with other flags keeps the data. */
interface PersistentAdapter {
  start(env: Record<string, string>): Promise<AdapterInstance>;
  dispose(): Promise<void>;
}

function hosted(): PersistentAdapter {
  const db = openNodeSqlite();
  return {
    async start(env) {
      const { MCP_RESOURCE_URL = '', OAUTH_ISSUER = '', ...vars } = env;
      const bindings: Env = { ...vars, MCP_RESOURCE_URL, OAUTH_ISSUER, DB: db };
      return { fetch: (input, init) => worker.fetch(new Request(input, init), bindings), close: async () => {} };
    },
    dispose: async () => db.close(),
  };
}

function selfHosted(): PersistentAdapter {
  const dir = mkdtempSync(join(tmpdir(), 'agentkit-mcp-subscriptions-'));
  return {
    async start(env) {
      const server = await startNodeServer({
        ...env,
        AGENTKIT_MCP_HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_PATH: join(dir, 'gateway.db'),
      });
      return {
        fetch: (input, init) => {
          const url = new URL(input);
          if (url.origin !== ORIGIN) throw new Error(`unexpected origin ${url.origin}`);
          return fetch(new URL(`${url.pathname}${url.search}`, server.url), init);
        },
        close: () => server.close(),
      };
    },
    dispose: async () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Unpadded base64url of `bytes`. */
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** The collector's rule: `akd1_` + base64url(HMAC-SHA-256(salt bytes, provider ‖ 0x00 ‖ account id)). */
async function accountKeyFor(salt: string, provider: string, providerAccountId: string): Promise<string> {
  const padded = salt
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(salt.length / 4) * 4, '=');
  const raw = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const message = new TextEncoder().encode(`${provider}\u0000${providerAccountId}`);
  return `akd1_${base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, message)))}`;
}

function snapshot(key: string, observedAt: number, used: number) {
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
          {
            kind: 'weekly',
            durationSeconds: 604_800,
            usedPercent: used,
            remainingPercent: 100 - used,
            resetAt: '2099-01-01T00:00:00Z',
            status: 'ok',
          },
        ],
      },
    ],
  });
}

// biome-ignore lint/suspicious/noExplicitAny: the scenario reads arbitrary JSON answers.
type Json = Record<string, any>;

function defineSubscriptionsScenario(name: string, makeAdapter: () => PersistentAdapter) {
  describe(`subscriptions end to end: ${name}`, () => {
    let issuer: TestIssuer;
    let adapter: PersistentAdapter;
    let instance: AdapterInstance | undefined;
    let env: Record<string, string>;
    const answers: string[] = [];
    const tokens = {} as Record<'consoleA' | 'laptop' | 'desktop' | 'agentOne' | 'agentTwo' | 'agentB', string>;
    const providerAccount = `acct-${crypto.randomUUID()}`;
    const state: Json = {};

    const app: AdapterFetch = async (input, init) => {
      if (!instance) throw new Error('adapter not started');
      const res = await instance.fetch(input, init);
      if (!res.headers.get('content-type')?.includes('text/event-stream') || init?.method === 'POST') {
        answers.push(await res.clone().text());
      }
      return res;
    };

    async function restart(flags: Record<string, string>) {
      await instance?.close();
      instance = await adapter.start({ ...env, ...flags });
    }

    async function api(method: string, path: string, bearer?: string, body?: unknown) {
      const headers: Record<string, string> = {};
      if (bearer) headers.authorization = `Bearer ${bearer}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await app(`${API}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, headers: res.headers, json: (text ? JSON.parse(text) : null) as Json };
    }

    async function tool(bearer: string, toolName: string, args: Record<string, unknown> = {}) {
      const client = new Client({ name: 'subscriptions-e2e', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(RESOURCE), {
          fetch: app as typeof fetch,
          requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
        }),
      );
      try {
        if (toolName === 'tools/list') {
          return { names: (await client.listTools()).tools.map((entry) => entry.name) } as Json;
        }
        const result = await client.callTool({ name: toolName, arguments: args });
        const text = (result.content as { type: string; text?: string }[] | undefined)?.[0]?.text ?? '{}';
        return ((result.structuredContent as Json | undefined) ?? JSON.parse(text)) as Json;
      } finally {
        await client.close();
      }
    }

    const metadata = async () =>
      (await (await app(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json()) as Json;

    beforeAll(async () => {
      issuer = await startTestIssuer();
      adapter = makeAdapter();
      env = {
        MCP_RESOURCE_URL: RESOURCE,
        OAUTH_ISSUER: issuer.issuer,
        OAUTH_JWKS_URL: issuer.jwksUrl,
        AUTH_MODE: 'required',
        DEPLOY_ENV: 'conformance',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        CONSOLE_ENABLED: 'true',
        CONSOLE_OAUTH_CLIENT_ID: CONSOLE,
      };
      const sign = (sub: string, client_id: string, scope: string, grant_id: string) =>
        issuer.sign({ sub, client_id, scope, grant_id }, RESOURCE);
      tokens.consoleA = await sign('owner-a', CONSOLE, 'subscriptions:manage', 'console-a');
      tokens.laptop = await sign('owner-a', 'ak-cli', 'subscriptions:report', 'laptop');
      tokens.desktop = await sign('owner-a', 'ak-cli', 'subscriptions:report', 'desktop');
      tokens.agentOne = await sign('owner-a', 'agent-one', QUOTA, 'one');
      tokens.agentTwo = await sign('owner-a', 'agent-two', QUOTA, 'two');
      tokens.agentB = await sign('owner-b', 'agent-one', QUOTA, 'one-b');
    });

    afterAll(async () => {
      await instance?.close();
      await adapter?.dispose();
      await issuer?.close();
    });

    it('is off by default: 404 subscriptions_disabled, no tools, no scopes', async () => {
      await restart({});
      expect((await metadata()).scopes_supported).not.toContain('subscriptions:read');
      const res = await api('GET', '/subscriptions', tokens.agentOne);
      expect(res.status).toBe(404);
      expect(res.json.error).toBe('subscriptions_disabled');
      expect(
        (await tool(tokens.agentOne, 'tools/list')).names.filter((n: string) => n.startsWith('subscription_')),
      ).toEqual([]);
    });

    it('pairs two devices of one owner onto one shared account', async () => {
      await restart({ SUBSCRIPTIONS_ENABLED: 'true' });
      expect((await metadata()).scopes_supported).toEqual(
        expect.arrayContaining(['subscriptions:read', 'subscriptions:manage', 'subscriptions:report']),
      );
      const salt = await api('GET', '/subscriptions/devices/identity-salt', tokens.laptop);
      expect(salt.status).toBe(200);
      expect((await api('GET', '/subscriptions/devices/identity-salt', tokens.desktop)).json.salt).toBe(salt.json.salt);
      state.salt = salt.json.salt;
      state.key = await accountKeyFor(salt.json.salt, 'codex', providerAccount);

      for (const [device, deviceId] of [
        [tokens.laptop, 'laptop-1'],
        [tokens.desktop, 'desktop-1'],
      ] as const) {
        const paired = await api('POST', '/subscriptions/devices/pairings', device, {
          deviceId,
          provider: 'codex',
          integration: 'codex_usage',
          accountKey: state.key,
        });
        expect(paired.status).toBe(201);
        const decided = await api(
          'POST',
          `/subscriptions/devices/pairings/${paired.json.id}/decision`,
          tokens.consoleA,
          { approve: true },
        );
        expect(decided.json.status).toBe('active');
        const status = await api('GET', `/subscriptions/devices/grants/${paired.json.id}`, device);
        const sent = await api(
          'POST',
          `/subscriptions/devices/grants/${paired.json.id}/snapshots?generation=${status.json.binding.generation}`,
          device,
          snapshot(state.key, Date.now() - 1000, deviceId === 'laptop-1' ? 20 : 25),
        );
        expect(sent.json).toMatchObject({ accepted: true });
        state[deviceId] = paired.json.id;
      }
      const accounts = await api('GET', '/subscriptions/owner/accounts', tokens.consoleA);
      expect(accounts.json.accounts).toHaveLength(1);
      state.account = accounts.json.accounts[0].id;
    });

    it('serves usage to the approved client only, through MCP and REST', async () => {
      const asked = await tool(tokens.agentOne, 'subscription_connect', {
        provider: 'codex',
        access: ['read', 'refresh'],
      });
      expect(asked.confirmationUrl).toBe(`${ORIGIN}/console/subscriptions/intents/${asked.intent.id}`);
      const decided = await api('POST', `/subscriptions/owner/intents/${asked.intent.id}/decision`, tokens.consoleA, {
        approve: true,
        accountId: state.account,
      });
      expect(decided.status).toBe(200);

      const usage = await tool(tokens.agentOne, 'subscription_usage', { accountIds: [state.account] });
      expect(usage.accounts[0].pools[0]).toMatchObject({ reporters: 2 });
      expect(usage.accounts[0].pools[0].windows[0]).toMatchObject({ remainingPercent: 75, freshness: 'fresh' });
      const rest = await api('GET', `/subscriptions/usage?accountIds=${state.account}`, tokens.agentOne);
      expect(rest.json.accounts).toEqual(usage.accounts);
      // Another client of the owner, and the same client id under another owner, see nothing.
      expect((await tool(tokens.agentTwo, 'subscription_list')).accounts).toEqual([]);
      const foreign = await tool(tokens.agentB, 'subscription_usage', { accountIds: [state.account] });
      expect(foreign.errors).toEqual([expect.objectContaining({ accountId: state.account, error: 'not_found' })]);

      // Both devices polled just now, so a refresh is requested and a second ask coalesces.
      const first = await tool(tokens.agentOne, 'subscription_refresh', { accountIds: [state.account] });
      expect(first.results[0]).toMatchObject({ status: 'requested' });
      const again = await api('POST', '/subscriptions/refresh', tokens.agentOne, { accountIds: [state.account] });
      expect(again.json.results[0]).toMatchObject({ status: 'coalesced' });
      const polled = await api('GET', `/subscriptions/devices/grants/${state['laptop-1']}`, tokens.laptop);
      expect(polled.json.refresh).not.toBeNull();
    });

    it('revokes the client and the device, then rolls back and restores', async () => {
      const revoked = await api('POST', '/subscriptions/owner/clients/revoke', tokens.consoleA, {
        clientId: 'agent-one',
      });
      expect(revoked.json.revoked).toBe(2);
      expect((await tool(tokens.agentOne, 'subscription_list')).accounts).toEqual([]);
      expect((await api('DELETE', `/subscriptions/devices/grants/${state['desktop-1']}`, tokens.desktop)).status).toBe(
        204,
      );
      const view = await api('GET', `/subscriptions/owner/accounts/${state.account}`, tokens.consoleA);
      expect(view.json.usage.pools[0].reporters).toBe(1);

      await restart({});
      for (const [path, bearer] of [
        ['/subscriptions/owner/accounts', tokens.consoleA],
        ['/subscriptions/devices/identity-salt', tokens.laptop],
        ['/subscriptions', tokens.agentOne],
      ] as const) {
        const res = await api('GET', path, bearer);
        expect(res.status, path).toBe(404);
        expect(res.json.error, path).toBe('subscriptions_disabled');
      }
      await restart({ SUBSCRIPTIONS_ENABLED: 'true' });
      const restored = await api('GET', `/subscriptions/owner/accounts/${state.account}`, tokens.consoleA);
      expect(restored.status).toBe(200);
      expect(restored.json.bindings.map((binding: Json) => binding.deviceId)).toEqual(['laptop-1']);
    });

    it('never answers a token, an account key or the raw provider id', () => {
      const all = answers.join('\n');
      for (const [label, value] of [
        ...Object.entries(tokens),
        ['account key', state.key],
        ['raw provider id', providerAccount],
      ]) {
        expect(all.includes(value as string), label).toBe(false);
      }
    });
  });
}

defineSubscriptionsScenario('hosted (Worker fetch handler)', hosted);
defineSubscriptionsScenario('self-hosted (Node server over HTTP)', selfHosted);
