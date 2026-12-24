/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallObject, type CallObjects, durableBackground, type ObjectState } from '../src/durable-calls.js';
import worker, { BackgroundCalls, type Env } from '../src/index.js';
import { wrangler } from './wrangler-config.js';

const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
/** Longest a call may take, with the minute its record needs (`toolCallKind`), in seconds. */
const LONGEST_CALL_S = 13 * 60;

/** The state of one object, with the storage that outlives its instances. */
function objectState() {
  const stored = new Map<string, unknown>();
  const alarms: number[] = [];
  const state: ObjectState = {
    storage: {
      get: async <T>(key: string) => stored.get(key) as T | undefined,
      put: async (key, value) => void stored.set(key, value),
      setAlarm: async (at) => void alarms.push(at),
      deleteAll: async () => stored.clear(),
    },
    waitUntil: () => undefined,
  };
  return { state, stored, alarms };
}

type Attempt = { jobId: string; takeover: boolean };

/** An object that records its attempts; `attempt` decides how each goes. */
function recordingObject(
  state: ObjectState,
  attempts: Attempt[],
  attempt: () => Promise<unknown> = async () => undefined,
) {
  class Recording extends CallObject<null> {
    protected async run(_env: null, jobId: string, { takeover }: { takeover: boolean }) {
      attempts.push({ jobId, takeover });
      return { again: (await attempt()) === 'again' };
    }
  }
  return new Recording(state, null);
}

/** A binding whose every name is the same object. */
const bindingOf = (object: { fetch(request: Request): Promise<Response> }, names: string[] = []): CallObjects => ({
  idFromName: (name) => {
    names.push(name);
    return name;
  },
  get: () => ({ fetch: (url, init) => object.fetch(new Request(url, init)) }),
});

afterEach(() => vi.restoreAllMocks());

describe('the object of a background call', () => {
  it('runs the job once from its alarm and leaves nothing behind', async () => {
    const { state, stored, alarms } = objectState();
    const attempts: Attempt[] = [];
    const names: string[] = [];
    const object = recordingObject(state, attempts);
    await durableBackground(bindingOf(object, names)).start('job-1');
    expect(names).toEqual(['job-1']);
    expect(alarms).toHaveLength(1);
    expect(attempts).toEqual([]);
    await object.alarm();
    expect(attempts).toEqual([{ jobId: 'job-1', takeover: false }]);
    expect(stored.size).toBe(0);
    // An alarm delivered twice finds nothing to do.
    await object.alarm();
    expect(attempts).toHaveLength(1);
  });

  it('gives a run that goes on another alarm, whose own interruption is told apart', async () => {
    const { state, stored, alarms } = objectState();
    const attempts: Attempt[] = [];
    const answers: (() => Promise<unknown>)[] = [async () => 'again', () => new Promise(() => undefined)];
    const object = recordingObject(state, attempts, () => (answers.shift() ?? (async () => undefined))());
    await durableBackground(bindingOf(object)).start('job-1');
    await object.alarm();
    expect(alarms).toHaveLength(2);
    expect(stored.get('job')).toBe('job-1');
    void object.alarm();
    await vi.waitFor(() => expect(attempts).toHaveLength(2));
    // The second attempt is stopped by the platform, which delivers its alarm again.
    await recordingObject(state, attempts).alarm();
    expect(attempts.map(({ takeover }) => takeover)).toEqual([false, false, true]);
    expect(stored.size).toBe(0);
  });

  it('takes the job over when the platform stopped the first attempt', async () => {
    const { state } = objectState();
    const attempts: Attempt[] = [];
    const first = recordingObject(state, attempts, () => new Promise(() => undefined));
    await durableBackground(bindingOf(first)).start('job-1');
    void first.alarm();
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    // The isolate is gone; the platform delivers the alarm again to a new instance.
    await recordingObject(state, attempts).alarm();
    expect(attempts).toEqual([
      { jobId: 'job-1', takeover: false },
      { jobId: 'job-1', takeover: true },
    ]);
  });

  it('sets no second alarm for a call that is started again while it runs', async () => {
    const { state, alarms } = objectState();
    let finish: (value?: unknown) => void = () => undefined;
    const object = recordingObject(state, [], () => new Promise((resolve) => (finish = resolve)));
    const background = durableBackground(bindingOf(object));
    await background.start('job-1');
    const run = object.alarm();
    await vi.waitFor(() => expect(finish).not.toBe(undefined));
    await background.start('job-1');
    expect(alarms).toHaveLength(1);
    finish();
    await run;
  });

  it('answers a watcher within its wait, and reports a binding that fails', async () => {
    const background = durableBackground(bindingOf(recordingObject(objectState().state, [])));
    expect(await background.watch('job-1', { waitMs: 5, seen: 3 })).toEqual({ ended: false, seen: 3 });
    await background.cancel('job-1');
    const broken = durableBackground(bindingOf({ fetch: async () => new Response(null, { status: 503 }) }));
    await expect(broken.start('job-1')).rejects.toThrow('503');
  });

  it('runs a stored call with the gateway module of the Worker, and its watcher hears of the end', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = openNodeSqlite();
    const env: Env = {
      MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
      OAUTH_ISSUER: 'https://staging.agentkit.best',
      AUTH_MODE: 'optional',
      DEPLOY_ENV: 'staging',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      DB: db,
    };
    await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' }, env);
    const now = Date.now();
    // Its call cannot be opened, so the attempt sends nothing and keeps an answer that says so.
    await db
      .prepare(
        `INSERT INTO jobs (id, owner, client_id, required_scope, kind, target, params, request_digest, origin, status,
           poll_interval_ms, created_at, updated_at, expires_at)
         VALUES ('job-1', 'user-1', 'client-1', 'mcp:invoke', 'tool_call', 'c-1', '{"read":false,"tool":"t","call":"{}"}',
           'd', 'mcp', 'working', 5000, ?, ?, ?)`,
      )
      .bind(now, now, now + 60_000)
      .run();
    const object = new BackgroundCalls(objectState().state, env);
    const background = durableBackground(bindingOf(object));
    await background.start('job-1');
    const news = background.watch('job-1', { waitMs: 5_000, seen: 0 });
    await object.alarm();
    expect(await news).toMatchObject({ ended: true });
    const job = await db.prepare("SELECT status, attempts, result FROM jobs WHERE id = 'job-1'").first();
    expect(job).toMatchObject({ status: 'completed', attempts: 1, result: expect.stringContaining('"isError":true') });
  });
});

describe('wrangler configuration of background calls', () => {
  it('binds the objects in every environment, and lets a deploy wait for the longest call', () => {
    type Objects = {
      durable_objects?: {
        bindings: { name: string; class_name: string }[];
        code_update_strategy: { mode: string; max_delay: number };
      };
    };
    const config = wrangler as unknown as Objects & {
      migrations: { new_sqlite_classes: string[] }[];
      env: Record<string, Objects>;
    };
    expect(config.migrations.flatMap((migration) => migration.new_sqlite_classes)).toEqual(['BackgroundCalls']);
    for (const objects of [config, config.env.staging, config.env.production]) {
      expect(objects?.durable_objects?.bindings).toEqual([{ name: 'BACKGROUND_CALLS', class_name: 'BackgroundCalls' }]);
      const strategy = objects?.durable_objects?.code_update_strategy;
      expect(strategy?.mode).toBe('deferred');
      expect(strategy?.max_delay).toBeGreaterThan(LONGEST_CALL_S);
    }
  });
});
