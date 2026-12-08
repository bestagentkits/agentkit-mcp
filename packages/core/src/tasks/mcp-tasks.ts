import type { AuthInfo, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Job } from './job-store.js';

/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663, protocol revision
 * 2026-07-28) on top of durable jobs. The pinned SDK ships no Tasks runtime, only the deprecated
 * 2025-11-25 vocabulary, so the wire shapes here follow the extension's published 2026-07-28 schema
 * (see docs/phase-0-evidence.md): `tasks/get`, `tasks/update` and `tasks/cancel`, the
 * `resultType: "task"` discriminator on `tools/call`, and `Task` with `ttlMs` and `pollIntervalMs`.
 * The 2025-11-25 experimental methods (`tasks/result`, `tasks/list`, the `task` request parameter)
 * are not served.
 */

export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';
/** The first protocol revision that defines the extension. */
const TASKS_MIN_PROTOCOL_VERSION = '2026-07-28';
const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Whether this request's client declared the Tasks extension in its per-request capabilities. Only a
 * 2026-07-28 (or later) envelope can: the extension is not defined on the 2025 protocol era, so a
 * legacy request is always non-declaring, whatever it sent at `initialize`.
 */
export function clientDeclaresTasks(ctx: ServerContext | undefined): boolean {
  const envelope: unknown = ctx?.mcpReq.envelope;
  if (!isRecord(envelope)) return false;
  const version = envelope[PROTOCOL_VERSION_KEY];
  if (typeof version !== 'string' || version < TASKS_MIN_PROTOCOL_VERSION) return false;
  const capabilities = envelope[CLIENT_CAPABILITIES_KEY];
  const extensions = isRecord(capabilities) ? capabilities.extensions : undefined;
  return isRecord(extensions) && isRecord(extensions[TASKS_EXTENSION_ID]);
}

/** The extension's `Task`. */
export interface WireTask {
  taskId: string;
  status: Job['status'];
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
}

export function taskOf(job: Job): WireTask {
  return {
    taskId: job.id,
    status: job.status,
    ...(job.statusMessage ? { statusMessage: job.statusMessage } : {}),
    createdAt: new Date(job.createdAt).toISOString(),
    lastUpdatedAt: new Date(job.updatedAt).toISOString(),
    ttlMs: job.expiresAt - job.createdAt,
    ...(job.status === 'working' || job.status === 'input_required' ? { pollIntervalMs: job.pollIntervalMs } : {}),
  };
}

/** `CreateTaskResult`: what a task-augmented `tools/call` answers once the job is stored. */
export function createTaskResult(job: Job): WireTask & { resultType: 'task' } {
  return { resultType: 'task', ...taskOf(job) };
}

/** `DetailedTask`: the task plus its result, error or outstanding input requests. */
export function detailedTaskOf(job: Job): Record<string, unknown> {
  const task: Record<string, unknown> = { ...taskOf(job) };
  if (job.status === 'completed') task.result = { resultType: 'complete', ...(job.result ?? { content: [] }) };
  if (job.status === 'failed') task.error = job.error ?? { code: ProtocolErrorCode.InternalError, message: 'Failed' };
  // No job kind asks for input yet; the field is required for this status.
  if (job.status === 'input_required') task.inputRequests = {};
  return task;
}

/** What the extension's methods need from the gateway: principal-bound reads and cancellation. */
export interface TaskAccess {
  /** The caller's job, `expired` when it is the caller's but past its TTL, or undefined. */
  get(taskId: string, ctx: ServerContext): Promise<Job | 'expired' | undefined>;
  /** Requests cancellation of the caller's job; false when the caller has no such job. */
  cancel(taskId: string, ctx: ServerContext): Promise<boolean>;
}

const TaskIdParams = z.looseObject({ taskId: z.string().min(1).max(128) });
const UpdateParams = z.looseObject({
  taskId: z.string().min(1).max(128),
  inputResponses: z.record(z.string(), z.unknown()),
});

const missingCapability = () =>
  new ProtocolError(ProtocolErrorCode.MissingRequiredClientCapability, 'Missing required client capability', {
    requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } },
  });

function notFound(expired: boolean, verb: string): ProtocolError {
  return new ProtocolError(
    ProtocolErrorCode.InvalidParams,
    `Failed to ${verb} task: ${expired ? 'Task has expired' : 'Task not found'}`,
  );
}

/**
 * Advertise the extension and serve its three methods. A client that did not declare the extension
 * on the request gets -32021 for every method, as the extension requires. Every method authorizes
 * the caller through `access` on each request; an unknown, foreign or revoked handle reads as not
 * found, so a handle never confirms that another principal's task exists.
 */
export function registerTasksExtension(server: McpServer, access: TaskAccess): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
  server.server.setRequestHandler('tasks/get', { params: TaskIdParams }, async (params, ctx) => {
    if (!clientDeclaresTasks(ctx)) throw missingCapability();
    const job = await access.get(params.taskId, ctx);
    if (job === undefined || job === 'expired') throw notFound(job === 'expired', 'retrieve');
    return detailedTaskOf(job);
  });
  server.server.setRequestHandler('tasks/update', { params: UpdateParams }, async (params, ctx) => {
    if (!clientDeclaresTasks(ctx)) throw missingCapability();
    const job = await access.get(params.taskId, ctx);
    if (job === undefined || job === 'expired') throw notFound(job === 'expired', 'update');
    // No job kind issues input requests, so no key is ever outstanding; the extension says to
    // ignore responses for keys that are not.
    return {};
  });
  server.server.setRequestHandler('tasks/cancel', { params: TaskIdParams }, async (params, ctx) => {
    if (!clientDeclaresTasks(ctx)) throw missingCapability();
    if (!(await access.cancel(params.taskId, ctx))) throw notFound(false, 'cancel');
    return {};
  });
}

/**
 * Serve the extension's three methods without advertising it, each refusing with the same -32021 a
 * non-declaring client gets: the answer a 2025-11-25 request has always received while the extension
 * is on, although that era is never told of the extension (it is not defined before 2026-07-28).
 * Every method, `tasks/update` included, checks only the task handle: the 2025 era does not carry
 * `inputResponses` through to the handler, and a refusal reads nothing else.
 */
export function registerTasksRefusal(server: McpServer): void {
  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel'] as const) {
    server.server.setRequestHandler(method, { params: TaskIdParams }, async () => {
      throw missingCapability();
    });
  }
}

/**
 * Where a request's background work runs past its response: the Workers `waitUntil`, or the Node
 * adapter's tracker. Bound to the request's `AuthInfo` (every task belongs to an authenticated
 * caller), the same object the MCP server receives.
 */
const backgrounds = new WeakMap<AuthInfo, (work: Promise<unknown>) => void>();

export function bindBackground(authInfo: AuthInfo, background: ((work: Promise<unknown>) => void) | undefined): void {
  if (background) backgrounds.set(authInfo, background);
}

/** Start `work` past the response, kept alive where the runtime can; failures are logged by name. */
export function runInBackground(authInfo: AuthInfo | undefined, work: () => Promise<unknown>): void {
  runDetached(work, authInfo ? backgrounds.get(authInfo) : undefined);
}

/**
 * Start `work` now without awaiting it, handing the promise to `keep` (a `waitUntil`) when given.
 * Failures are logged by error name only, never with their message.
 */
export function runDetached(work: () => Promise<unknown>, keep: ((work: Promise<unknown>) => void) | undefined): void {
  const promise = Promise.resolve()
    .then(work)
    .catch((error: unknown) => {
      console.error('background task failed', error instanceof Error ? error.name : 'unknown');
    });
  try {
    keep?.(promise);
  } catch {
    // The request's context already ended; the work still runs while the runtime lives.
  }
}
