import { abortAttempts, type CallBackground, watchAttempt } from '@agentkit-mcp/core';
import { withRequestContext } from './request-context.js';

/**
 * Where long tool calls run on Workers (ADR 0064): one Durable Object per call. A request's own work is
 * cut off soon after its caller leaves, while an object's alarm may run for 15 minutes, runs again when
 * the platform stops it, and is found again by the call's id. The object holds the id only: the call and
 * its result stay sealed in the database.
 */

interface ObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  setAlarm(at: number): Promise<void>;
  deleteAll(): Promise<void>;
}

/** The part of a Durable Object's state used here. */
export interface ObjectState {
  storage: ObjectStorage;
  waitUntil(work: Promise<unknown>): void;
}

/** The part of a Durable Object binding used here. */
export interface CallObjects {
  idFromName(name: string): unknown;
  get(id: never): { fetch(url: string, init: RequestInit): Promise<Response> };
}

type Ask =
  | { do: 'start'; jobId: string }
  | { do: 'watch'; jobId: string; waitMs: number; seen: number }
  | { do: 'cancel'; jobId: string };

/** The background of a Worker's requests: each call is handed to its own object. */
export function durableBackground(objects: CallObjects): CallBackground {
  const ask = async (question: Ask): Promise<unknown> => {
    // Justified cast: the id goes back to the binding that made it.
    const object = objects.get(objects.idFromName(question.jobId) as never);
    // Only this binding reaches the object; the host is a placeholder.
    const response = await object.fetch('https://calls.internal/', { method: 'POST', body: JSON.stringify(question) });
    if (!response.ok) throw new Error(`background call object answered ${response.status}`);
    return response.json();
  };
  return {
    async start(jobId) {
      await ask({ do: 'start', jobId });
    },
    async watch(jobId, options) {
      return (await ask({ do: 'watch', jobId, ...options })) as Awaited<ReturnType<typeof watchAttempt>>;
    },
    async cancel(jobId) {
      await ask({ do: 'cancel', jobId });
    },
  };
}

/** Runs one attempt of the job in this isolate; `again` when it goes on in another one. */
export type RunJob<Env> = (env: Env, jobId: string, attempt: { takeover: boolean }) => Promise<{ again: boolean }>;

/** The object of one call; a subclass says how its environment runs a job. */
export abstract class CallObject<Env> {
  private running = false;

  constructor(
    private readonly state: ObjectState,
    private readonly env: Env,
  ) {}

  protected abstract run(...args: Parameters<RunJob<Env>>): ReturnType<RunJob<Env>>;

  async fetch(request: Request): Promise<Response> {
    const question = (await request.json()) as Ask;
    if (question.do === 'start') {
      if (!this.running) {
        await this.state.storage.put('job', question.jobId);
        await this.state.storage.setAlarm(Date.now());
      }
      return Response.json({});
    }
    if (question.do === 'cancel') {
      abortAttempts([question.jobId]);
      return Response.json({});
    }
    const { jobId, waitMs, seen } = question;
    return Response.json(await watchAttempt(jobId, { waitMs, seen }));
  }

  async alarm(): Promise<void> {
    const { storage } = this.state;
    const jobId = await storage.get<string>('job');
    if (jobId === undefined) return;
    // Set by an earlier alarm that never got to its end: the platform stopped it, so whatever attempt
    // still holds the job is dead.
    const takeover = (await storage.get<boolean>('tried')) === true;
    if (!takeover) await storage.put('tried', true);
    this.running = true;
    let again: boolean;
    try {
      ({ again } = await withRequestContext(this.state, () => this.run(this.env, jobId, { takeover })));
    } finally {
      this.running = false;
    }
    if (again) {
      // A workflow run stored how far it got; each attempt has the whole time of an alarm.
      await storage.put('tried', false);
      await storage.setAlarm(Date.now());
    } else await storage.deleteAll();
  }
}
