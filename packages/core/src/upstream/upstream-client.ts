import {
  type CallToolResult,
  Client,
  type ClientOptions,
  type CompleteRequest,
  type CompleteResult,
  type FetchLike,
  type GetPromptResult,
  type Implementation,
  type ListToolsResult,
  type Prompt,
  ProtocolError,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplateType as ResourceTemplate,
  SdkError,
  SdkErrorCode,
  type ServerCapabilities,
  StreamableHTTPClientTransport,
  type Tool,
} from '@modelcontextprotocol/client';
import * as z from 'zod/v4';
import { DEFAULT_UPSTREAM_MAX_RESULT_BYTES } from '../config.js';
import {
  type ProtocolEra,
  UPSTREAM_MODERN_VERSION,
  UPSTREAM_PROTOCOL_VERSIONS,
  upstreamEraOrder,
} from '../protocol/eras.js';
import { credentialSecrets, type UpstreamCredential } from './credential.js';
import { StreamLineage } from './stream-lineage.js';
import {
  classifyUpstreamError,
  noteToolCallFailure,
  type ResponseObservation,
  scrubUpstreamText,
  UpstreamError,
} from './upstream-error.js';

/**
 * Client for one upstream Streamable HTTP MCP server. Each operation opens a fresh session,
 * negotiates the protocol independently of the downstream side (in the upstream's own era, see
 * {@link upstreamEraOrder}), and always closes the client.
 * Only the stored upstream credential's headers are sent; the gateway's own access token never is.
 * All network access goes through the injected `fetch` (the SSRF-safe fetch in production).
 */
export interface UpstreamTarget {
  url: string;
  credential: UpstreamCredential;
  fetch: FetchLike;
  /** Identity announced to the upstream. */
  clientInfo?: Implementation;
  /**
   * The revision this upstream last negotiated (stored on its connection), used as the cached era
   * verdict: a modern revision makes the client open with the pinned modern era, anything else with
   * the legacy handshake. Either way the other era is tried once when the first is refused as an era
   * mismatch.
   */
  protocolVersion?: string | null;
}

export interface CallOptions {
  /** Overall deadline for connect plus the operation. */
  timeoutMs?: number;
  /** Caller cancellation; aborting it aborts the in-flight upstream HTTP request. */
  signal?: AbortSignal;
  /**
   * Whether a failed resume of one of the operation's own broken response streams can never
   * succeed, for example because the caller's request allowance refused it. The SDK only reports a
   * failed resume and keeps the request pending, so a permanent failure ends the operation at once
   * with that failure instead of waiting for the deadline. A resume is a GET carrying the
   * `Last-Event-ID` of the last event of the stream it continues; `resumeFailureScope` decides how
   * a resume that may continue either kind of stream is treated. A failed resume that certainly
   * reconnects the standalone background stream never ends the operation.
   */
  resumeFailureIsFinal?: (error: unknown) => boolean;
  /**
   * Called once when the era tried first was refused as an era mismatch by a single request the
   * upstream answered without a redirect, before the other era is tried. A caller holding a request
   * allowance may raise it by one, so a stale stored era costs no request of the operation itself.
   */
  onEraRefused?: () => void;
  /**
   * Called when the operation's session opened in the other era than the stored one suggested, with
   * the revision it negotiated, so the caller can store it the way a refresh would and the next
   * operation opens in the working era at once.
   */
  onEraChanged?: (negotiatedVersion: string) => void;
  /**
   * Which failed resumes `resumeFailureIsFinal` may end the operation for. A resume is matched to a
   * stream by the last event id of each: a server may number each stream from 1 (ids need only be
   * unique within one stream), so the same id can be the last of an own response stream and of the
   * standalone background stream, and the resume is unsure.
   * - `possible-own` (the default): an own or unsure resume. A failed background reconnect that
   *   shares the id may then end the operation too.
   * - `certain-own`: only a resume that can continue nothing but an own stream. A failed own resume
   *   that shares the background stream's id then waits for the deadline.
   */
  resumeFailureScope?: 'possible-own' | 'certain-own';
}

/** One progress update relayed from the upstream, already validated and scrubbed. */
export interface UpstreamProgress {
  progress: number;
  total?: number;
  message?: string;
}

export interface ToolCallOptions extends CallOptions {
  /**
   * Cap on every byte the upstream sends during the call (handshake, notifications and the result),
   * counted as the bodies stream. Past it the call is refused with `too_large`; nothing is truncated.
   */
  maxResultBytes?: number;
  /**
   * Receives the upstream's progress notifications for this call. When set, a progress token is sent
   * upstream. Only strictly increasing, finite progress values are passed on, at most
   * `MAX_RELAYED_PROGRESS` times per call and at most once per `progressIntervalMs` (a burst is
   * coalesced to its latest update). `total` is passed on only when it is finite, at least
   * `progress`, and not smaller than the last total passed on.
   */
  onProgress?: (progress: UpstreamProgress) => void;
  /** Minimum milliseconds between relayed progress updates; default `PROGRESS_INTERVAL_MS`. */
  progressIntervalMs?: number;
  /**
   * Called when the upstream sends `notifications/tools/list_changed` during the call, so the caller
   * can mark the catalog stale for the next refresh. Never changes the call itself.
   */
  onToolListChanged?: () => void;
}

export interface ListLimits extends CallOptions {
  maxPages?: number;
  maxTools?: number;
  /** Cap on the serialized size of all tool definitions. */
  maxBytes?: number;
  /**
   * Cap on every byte the upstream sends during the listing (handshake, the standalone stream and
   * every page), counted as the bodies stream, so an oversized catalog fails with `too_large`
   * before it is parsed. Unset, only the fetch's own response limit applies.
   */
  maxResponseBytes?: number;
  /**
   * Also read the first page of `prompts/list`, `resources/list` and `resources/templates/list`,
   * each only when the upstream advertises the capability, after the tools. These lists are
   * optional: a failure of one leaves it `null` (unknown) instead of failing the listing, and only
   * the caller's own cancellation still fails it.
   */
  catalogLists?: {
    /** Items kept per list; the rest of the page is dropped. */
    maxItems: number;
    /** Called with the number of optional lists about to be requested, before the first one. */
    beforeLists?: (count: number) => void;
  };
}

export interface UpstreamSession {
  negotiatedVersion: string | null;
  serverInfo: Implementation | null;
  capabilities: ServerCapabilities | null;
  instructions: string | null;
}

export interface TestConnectionResult extends UpstreamSession {
  /** First `tools/list` page only. */
  tools: Tool[];
  hasMoreTools: boolean;
}

export interface ListAllToolsResult extends UpstreamSession {
  tools: Tool[];
  pages: number;
  bytes: number;
  /**
   * The optional lists (see `ListLimits.catalogLists`): empty when the upstream does not offer the
   * capability, `null` when it was not requested or could not be read.
   */
  prompts: Prompt[] | null;
  resources: Resource[] | null;
  resourceTemplates: ResourceTemplate[] | null;
}

export const UPSTREAM_DEFAULTS = {
  timeoutMs: 30_000,
  maxPages: 50,
  maxTools: 1000,
  maxBytes: 4 * 1024 * 1024,
  maxResultBytes: DEFAULT_UPSTREAM_MAX_RESULT_BYTES,
} as const;

/** Progress notifications relayed per tool call; later ones are dropped. */
export const MAX_RELAYED_PROGRESS = 1000;

/** Default minimum spacing of relayed progress updates. */
export const PROGRESS_INTERVAL_MS = 100;

const DEFAULT_CLIENT_INFO: Implementation = { name: 'agentkit-mcp-gateway', version: '1.0.0' };

interface Operation {
  client: Client;
  signal: AbortSignal;
  remainingMs: () => number;
  /** Mark that the upstream tool itself is being invoked, for error classification. */
  enterToolCall: () => void;
}

/**
 * Counts response bytes across one operation. Past the cap it errors the stream and aborts the whole
 * operation, so the pending request settles at once and at most one chunk past the cap is held.
 */
class ByteBudget {
  private used = 0;
  exceeded = false;
  readonly controller = new AbortController();
  constructor(
    readonly maxBytes: number,
    /** The error the operation fails with once the cap is passed. */
    readonly tooLarge: (maxBytes: number) => UpstreamError,
  ) {}

  private overflow(): UpstreamError {
    this.exceeded = true;
    this.controller.abort();
    return this.tooLarge(this.maxBytes);
  }

  /** Wrap a response so its body counts against the budget. */
  cap(response: Response): Response {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > this.maxBytes - this.used) {
      response.body?.cancel().catch(() => undefined);
      throw this.overflow();
    }
    if (!response.body) return response;
    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          this.used += chunk.byteLength;
          if (this.used > this.maxBytes) controller.error(this.overflow());
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(counted, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
}

function tooLargeListing(maxBytes: number): UpstreamError {
  return new UpstreamError('too_large', `Upstream responses exceeded ${maxBytes} bytes while listing tools`);
}

function tooLargeResult(maxBytes: number): UpstreamError {
  return new UpstreamError(
    'too_large',
    `Upstream result exceeded ${maxBytes} bytes and was discarded; the tool may still have run. ` +
      'Ask for less data, for example with paging or filters.',
  );
}

/**
 * The raw error each classified failure came from, kept out of the `UpstreamError` itself (whose
 * message and fields are safe to show) so a caller can still tell which request failed.
 */
const failureSources = new WeakMap<UpstreamError, unknown>();

/** `too_large` failures raised because the operation's `maxResponseBytes` cap was passed. */
const responseCapFailures = new WeakSet<UpstreamError>();

/**
 * Whether an upstream operation failed because the upstream sent more than its `maxResponseBytes`
 * cap, as opposed to another limit (pages, tools, serialized tool size) or an upstream error.
 */
export function exceededResponseCap(error: unknown): boolean {
  return error instanceof UpstreamError && responseCapFailures.has(error);
}

/**
 * Whether an upstream operation's failure was caused by `match`: the raw error it failed with, or
 * anything in that error's cause chain. Lets a caller that wraps the fetch tell its own refusal of
 * the failing request apart from an unrelated upstream error.
 */
export function upstreamFailureCausedBy(error: unknown, match: (cause: unknown) => boolean): boolean {
  let current = error instanceof UpstreamError && failureSources.has(error) ? failureSources.get(error) : error;
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth++) {
    if (match(current)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Whether a request resumes a broken response stream: a GET carrying `Last-Event-ID`. */
function isResume(init: RequestInit | undefined): boolean {
  return (init?.method ?? 'GET').toUpperCase() === 'GET' && new Headers(init?.headers).has('last-event-id');
}

/** JSON-RPC `UnsupportedProtocolVersion`: the upstream refused the revision the client asked for. */
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
/** Most of a refusal body read to find the revisions it names; the rest is never buffered. */
const MAX_REFUSAL_BYTES = 16 * 1024;
/** Revisions kept from one refusal, each a short token, so a hostile body cannot flood an error. */
const MAX_REFUSAL_VERSIONS = 8;
const VERSION_TOKEN = /^[\w.-]{1,32}$/;

/**
 * How the upstream refused the first request of a session attempt with HTTP 400 or 404: always a
 * JSON-RPC error body, and the revisions it named when that error is `-32022` with
 * `data.supported` (only short revision tokens are kept).
 */
interface Refusal {
  supported?: readonly string[];
}

/**
 * The first `maxBytes` of a response body copy, decoded; the original body is left untouched. At
 * most `maxBytes` are ever copied: a chunk crossing the limit is cut there and the copy cancelled.
 */
async function readPrefix(response: Response, maxBytes: number): Promise<string> {
  const reader = response.clone().body?.getReader();
  if (!reader) return '';
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, maxBytes - size);
      bytes.set(part, size);
      size += part.byteLength;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(bytes.subarray(0, size));
}

/**
 * The refusal a `400` or `404` answer carries, if its body is a JSON-RPC error. The body is
 * untrusted and never shown as-is: only a numeric error code makes it a refusal, and only short
 * revision tokens of a `-32022` error are kept.
 */
async function readRefusal(response: Response): Promise<Refusal | undefined> {
  let body: unknown;
  try {
    body = JSON.parse(await readPrefix(response, MAX_REFUSAL_BYTES));
  } catch {
    return undefined;
  }
  const error = (body as { error?: { code?: unknown; data?: { supported?: unknown } } } | null)?.error;
  if (typeof error?.code !== 'number') return undefined;
  if (error.code !== UNSUPPORTED_PROTOCOL_VERSION || !Array.isArray(error.data?.supported)) return {};
  const supported = error.data.supported
    .filter((version): version is string => typeof version === 'string' && VERSION_TOKEN.test(version))
    .slice(0, MAX_REFUSAL_VERSIONS);
  return { supported };
}

/** What one attempt to open a session in one era sent and was answered. */
interface Attempt {
  era: ProtocolEra;
  /** Requests the attempt sent, the synthetic standalone stream refusal excluded. */
  requests: number;
  /** Whether any of its answers came through a redirect. */
  redirected: boolean;
  /** The HTTP status that answered its first request. */
  status: number | undefined;
  /** How its first request was refused, when it was refused with a JSON-RPC error. */
  refusal: Refusal | undefined;
}

function newAttempt(era: ProtocolEra): Attempt {
  return { era, requests: 0, redirected: false, status: undefined, refusal: undefined };
}

/**
 * Whether the attempt that failed to open a session in its era failed because the upstream plausibly
 * speaks only the other era. A refusal naming revisions decides on its own: the legacy handshake is
 * a mismatch only when the list names the pinned modern revision, a modern discovery whenever it
 * names any. Without a list, a JSON-RPC error answering the handshake or discovery (in an HTTP 400
 * or 404 body, or in a successful HTTP answer) counts, and so does a modern discovery the upstream
 * answered but not as a modern server (`EraNegotiationFailed`). Authentication refusals (401, 403),
 * server errors (5xx), transport failures and timeouts are never era mismatches and are reported as
 * they are.
 */
function eraMismatch(attempt: Attempt, error: unknown): boolean {
  const supported = attempt.refusal?.supported;
  if (supported) return attempt.era === 'modern' || supported.includes(UPSTREAM_MODERN_VERSION);
  if (attempt.refusal) return true;
  const status = attempt.status;
  if (status === undefined || status >= 500 || status === 401 || status === 403) return false;
  if (status >= 200 && status < 300 && ProtocolError.isInstance(error)) return true;
  return attempt.era === 'modern' && SdkError.isInstance(error) && error.code === SdkErrorCode.EraNegotiationFailed;
}

/**
 * The failure for an upstream that opened no session and whose refusals named no revision the
 * upstream client can negotiate ({@link UPSTREAM_PROTOCOL_VERSIONS}), else undefined. Only consulted
 * before a session opens: a later failure is the operation's own and is classified as it is.
 */
function noSharedVersion(attempts: readonly Attempt[]): UpstreamError | undefined {
  const named = attempts.flatMap((attempt) => (attempt.refusal?.supported ? [attempt.refusal.supported] : []));
  if (named.length === 0 || named.some((list) => list.some((v) => UPSTREAM_PROTOCOL_VERSIONS.includes(v)))) {
    return undefined;
  }
  const offered = [...new Set(named.flat())];
  return new UpstreamError(
    'protocol_error',
    `The upstream server supports MCP protocol versions ${offered.length > 0 ? offered.join(', ') : 'none'}, and the gateway can negotiate only ${UPSTREAM_PROTOCOL_VERSIONS.join(', ')} with upstream servers. ` +
      'Ask the server operator to enable one of these versions.',
    UNSUPPORTED_PROTOCOL_VERSION,
  );
}

/**
 * Client options for one era. The gateway declares no client capabilities (no sampling, elicitation,
 * roots or extensions), and a 2026 `input_required` answer is not fulfilled: it surfaces as an error
 * instead of asking the gateway for input it has no way to obtain.
 */
function clientOptions(era: ProtocolEra): ClientOptions {
  return {
    capabilities: {},
    inputRequired: { autoFulfill: false },
    versionNegotiation: { mode: era === 'modern' ? { pin: UPSTREAM_MODERN_VERSION } : 'legacy' },
  };
}

/** `_meta` keys the specification reserves outside the prefixed namespace. */
const RESERVED_META_NAMES = new Set(['progressToken', 'traceparent', 'tracestate', 'baggage']);

/**
 * Whether a `_meta` key is reserved for the protocol: one of the unprefixed reserved names, or a
 * prefix whose second label is `modelcontextprotocol` or `mcp` (`io.modelcontextprotocol/`,
 * `dev.mcp/`). Such keys describe one protocol hop, so an upstream's never describe the gateway's.
 */
export function isReservedMetaKey(key: string): boolean {
  if (RESERVED_META_NAMES.has(key)) return true;
  const slash = key.indexOf('/');
  if (slash <= 0) return false;
  const second = key.slice(0, slash).split('.')[1];
  return second === 'modelcontextprotocol' || second === 'mcp';
}

/** A tool result without the protocol-reserved `_meta` keys of the upstream hop; other keys stay. */
function withoutHopMeta(result: CallToolResult): CallToolResult {
  const meta = result._meta;
  if (!meta || typeof meta !== 'object') return result;
  const kept = Object.entries(meta).filter(([key]) => !isReservedMetaKey(key));
  if (kept.length === Object.keys(meta).length) return result;
  const { _meta: _dropped, ...rest } = result;
  return kept.length > 0 ? { ...rest, _meta: Object.fromEntries(kept) } : rest;
}

async function withUpstream<T>(
  target: UpstreamTarget,
  options: CallOptions & {
    maxResponseBytes?: number;
    tooLarge?: (maxBytes: number) => UpstreamError;
    onToolListChanged?: () => void;
  },
  run: (op: Operation) => Promise<T>,
): Promise<{ session: UpstreamSession; value: T }> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_DEFAULTS.timeoutMs;
  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const tooLarge = options.tooLarge ?? tooLargeResult;
  const budget =
    options.maxResponseBytes === undefined ? undefined : new ByteBudget(options.maxResponseBytes, tooLarge);
  const resume = { controller: new AbortController(), failure: undefined as unknown };
  const signals = [
    deadline,
    ...(options.signal ? [options.signal] : []),
    ...(budget ? [budget.controller.signal] : []),
    ...(options.resumeFailureIsFinal ? [resume.controller.signal] : []),
  ];
  const signal = signals.length === 1 ? deadline : AbortSignal.any(signals);
  const observed: ResponseObservation = {};
  /** Every attempt to open a session, in order; the last one is in progress while `connecting`. */
  const attempts: Attempt[] = [];
  let connecting = false;
  /**
   * Set when the session opens in the fallback era. Its standalone stream GET is then answered
   * locally with 405 instead of being sent: the fallback already spent a request, and the stream
   * only carries notifications the short session would rarely see.
   */
  let skipStandaloneStream = false;
  const upstreamFetch = target.fetch;
  const lineage = options.resumeFailureIsFinal ? new StreamLineage() : undefined;
  const scope = options.resumeFailureScope ?? 'possible-own';
  const guardedFetch: FetchLike = async (input, init) => {
    if (skipStandaloneStream && (init?.method ?? 'GET').toUpperCase() === 'GET' && !isResume(init)) {
      return new Response(null, { status: 405, headers: { allow: 'POST' } });
    }
    const attempt = connecting ? attempts.at(-1) : undefined;
    if (attempt) attempt.requests += 1;
    const route = lineage?.route(init) ?? {};
    let response: Response;
    try {
      response = await upstreamFetch(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      });
    } catch (error) {
      const ends = route.resume === 'own' || (route.resume === 'unsure' && scope === 'possible-own');
      if (ends && resume.failure === undefined && options.resumeFailureIsFinal?.(error)) {
        resume.failure = error;
        resume.controller.abort(error);
      }
      throw error;
    }
    observed.status = response.status;
    observed.challenged = response.headers.has('www-authenticate');
    if (attempt) {
      attempt.redirected ||= response.redirected;
      if (attempt.requests === 1) {
        attempt.status = response.status;
        if (response.status === 400 || response.status === 404) attempt.refusal = await readRefusal(response);
      }
    }
    const capped = budget ? budget.cap(response) : response;
    return lineage ? lineage.track(capped, route) : capped;
  };
  const headers = { ...(target.credential.type === 'none' ? {} : (target.credential.headers ?? {})) };
  const onToolListChanged = options.onToolListChanged;
  const opened: Client[] = [];
  /** Set once a session opened, in either era; failures after it are never era failures. */
  let sessionOpened = false;
  let toolCall = false;
  const remainingMs = () => Math.max(1, timeoutMs - (Date.now() - startedAt));
  /** Open one session in `era`; every client opened is closed when the operation ends. */
  const open = async (attempt: Attempt): Promise<Client> => {
    attempts.push(attempt);
    const transport = new StreamableHTTPClientTransport(new URL(target.url), {
      fetch: guardedFetch,
      requestInit: { headers },
      redirectPolicy: 'same-origin',
      onInsufficientScope: 'throw',
    });
    const client = new Client(target.clientInfo ?? DEFAULT_CLIENT_INFO, clientOptions(attempt.era));
    opened.push(client);
    if (onToolListChanged) client.setNotificationHandler('notifications/tools/list_changed', () => onToolListChanged());
    await client.connect(transport, { signal, timeout: remainingMs() });
    return client;
  };
  try {
    signal.throwIfAborted();
    const [first, second] = upstreamEraOrder(target.protocolVersion);
    const refused = newAttempt(first);
    let client: Client;
    connecting = true;
    try {
      client = await open(refused);
    } catch (error) {
      if (!eraMismatch(refused, error)) throw error;
      // One direct answer is all the refusal cost; anything more is charged to the operation.
      if (refused.requests === 1 && !refused.redirected) options.onEraRefused?.();
      skipStandaloneStream = second === 'legacy';
      const fallback = newAttempt(second);
      try {
        client = await open(fallback);
      } catch (fallbackError) {
        // The other era is not spoken either: the first refusal describes the upstream best.
        throw eraMismatch(fallback, fallbackError) ? error : fallbackError;
      }
      const negotiated = client.getNegotiatedProtocolVersion();
      if (negotiated) options.onEraChanged?.(negotiated);
    } finally {
      connecting = false;
    }
    sessionOpened = true;
    const session: UpstreamSession = {
      negotiatedVersion: client.getNegotiatedProtocolVersion() ?? null,
      serverInfo: client.getServerVersion() ?? null,
      capabilities: client.getServerCapabilities() ?? null,
      instructions: client.getInstructions() ?? null,
    };
    const value = await run({ client, signal, remainingMs, enterToolCall: () => (toolCall = true) });
    // A step that tolerates its own failure (an optional catalog list) still ends the operation.
    if (resume.failure !== undefined) throw resume.failure;
    return { session, value };
  } catch (error) {
    if (budget?.exceeded) {
      const capped = tooLarge(budget.maxBytes);
      responseCapFailures.add(capped);
      if (toolCall) noteToolCallFailure(capped);
      throw capped;
    }
    const unsupported = sessionOpened ? undefined : noSharedVersion(attempts);
    if (unsupported) {
      failureSources.set(unsupported, error);
      throw unsupported;
    }
    // A request that ended because its stream could not be resumed failed with the resume's error.
    const failure = resume.failure !== undefined ? resume.failure : error;
    const classified = classifyUpstreamError(failure, {
      toolCall,
      deadline,
      callerSignal: options.signal,
      observed,
      secrets: credentialSecrets(target.credential),
    });
    if (classified !== failure) failureSources.set(classified, failure);
    if (toolCall) noteToolCallFailure(classified);
    throw classified;
  } finally {
    // Closing is best effort: the result (or classified error) is already determined.
    await Promise.all(opened.map((client) => client.close().catch(() => undefined)));
  }
}

function listPage(op: Operation, cursor: string | undefined): Promise<ListToolsResult> {
  // `Client.listTools()` without a cursor walks every page; a raw request fetches exactly one.
  return op.client.request(
    { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
    { signal: op.signal, timeout: op.remainingMs() },
  );
}

/** Connect and read the first `tools/list` page. Never invokes a tool. */
export async function testConnection(target: UpstreamTarget, options: CallOptions = {}): Promise<TestConnectionResult> {
  const { session, value } = await withUpstream(
    target,
    options,
    async (op): Promise<ListToolsResult> =>
      op.client.getServerCapabilities()?.tools ? listPage(op, undefined) : { tools: [] },
  );
  return { ...session, tools: value.tools, hasMoreTools: Boolean(value.nextCursor) };
}

type CatalogLists = Pick<ListAllToolsResult, 'prompts' | 'resources' | 'resourceTemplates'>;

const NO_LISTS: CatalogLists = { prompts: null, resources: null, resourceTemplates: null };

/**
 * The first page of each optional list the upstream advertises, at most `maxItems` items each. A
 * list that fails is `null`, so a misbehaving optional method never costs the tool catalog; only
 * the caller's own cancellation is rethrown.
 */
async function listCatalogExtras(
  op: Operation,
  capabilities: ServerCapabilities | undefined,
  options: NonNullable<ListLimits['catalogLists']>,
  callerSignal: AbortSignal | undefined,
): Promise<CatalogLists> {
  const offersPrompts = Boolean(capabilities?.prompts);
  const offersResources = Boolean(capabilities?.resources);
  options.beforeLists?.((offersPrompts ? 1 : 0) + (offersResources ? 2 : 0));
  const firstPage = async <T>(read: () => Promise<T[]>): Promise<T[] | null> => {
    try {
      return (await read()).slice(0, options.maxItems);
    } catch (error) {
      if (callerSignal?.aborted) throw error;
      return null;
    }
  };
  const request = { signal: op.signal, timeout: op.remainingMs() };
  return {
    prompts: offersPrompts
      ? await firstPage(async () => (await op.client.request({ method: 'prompts/list', params: {} }, request)).prompts)
      : [],
    resources: offersResources
      ? await firstPage(
          async () => (await op.client.request({ method: 'resources/list', params: {} }, request)).resources,
        )
      : [],
    resourceTemplates: offersResources
      ? await firstPage(
          async () =>
            (await op.client.request({ method: 'resources/templates/list', params: {} }, request)).resourceTemplates,
        )
      : [],
  };
}

/**
 * Read every `tools/list` page within page, count, byte and time limits; exceeding one is
 * `too_large`. With `catalogLists`, also read the optional prompt and resource lists.
 */
export async function listAllTools(target: UpstreamTarget, limits: ListLimits = {}): Promise<ListAllToolsResult> {
  const maxPages = limits.maxPages ?? UPSTREAM_DEFAULTS.maxPages;
  const maxTools = limits.maxTools ?? UPSTREAM_DEFAULTS.maxTools;
  const maxBytes = limits.maxBytes ?? UPSTREAM_DEFAULTS.maxBytes;
  const { maxResponseBytes, catalogLists } = limits;
  if (maxResponseBytes !== undefined && (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0)) {
    throw new RangeError('maxResponseBytes must be a positive integer');
  }
  const { session, value } = await withUpstream(target, { ...limits, tooLarge: tooLargeListing }, async (op) => {
    const tools: Tool[] = [];
    let bytes = 0;
    let pages = 0;
    const capabilities = op.client.getServerCapabilities();
    if (capabilities?.tools) {
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        if (pages >= maxPages) throw new UpstreamError('too_large', `Upstream tool list exceeds ${maxPages} pages`);
        const page = await listPage(op, cursor);
        pages += 1;
        bytes += new TextEncoder().encode(JSON.stringify(page.tools)).length;
        if (bytes > maxBytes) throw new UpstreamError('too_large', `Upstream tool list exceeds ${maxBytes} bytes`);
        tools.push(...page.tools);
        if (tools.length > maxTools) throw new UpstreamError('too_large', `Upstream lists more than ${maxTools} tools`);
        cursor = page.nextCursor || undefined;
        if (cursor !== undefined) {
          if (seenCursors.has(cursor)) {
            throw new UpstreamError('protocol_error', 'Upstream repeated a pagination cursor');
          }
          seenCursors.add(cursor);
        }
      } while (cursor !== undefined);
    }
    const lists = catalogLists ? await listCatalogExtras(op, capabilities, catalogLists, limits.signal) : NO_LISTS;
    return { tools, pages, bytes, lists };
  });
  return { ...session, tools: value.tools, pages: value.pages, bytes: value.bytes, ...value.lists };
}

/**
 * Turn the caller's progress callback into the SDK's: drop non-finite or non-increasing values, keep
 * `total` only when it is consistent, scrub credentials and hidden characters from the message,
 * relay at most once per `intervalMs` (the latest update of a burst is delivered when the interval
 * ends), and stop after `MAX_RELAYED_PROGRESS` updates. `settle` delivers a still pending update
 * when the call ends, so the caller always sees the latest progress before the result.
 */
function progressRelay(
  onProgress: (progress: UpstreamProgress) => void,
  secrets: readonly string[],
  intervalMs: number,
): { onprogress: (progress: { progress: number; total?: number; message?: string }) => void; settle: () => void } {
  let last = Number.NEGATIVE_INFINITY;
  let lastTotal = Number.NEGATIVE_INFINITY;
  let relayed = 0;
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let pending: UpstreamProgress | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = (progress: UpstreamProgress) => {
    if (relayed >= MAX_RELAYED_PROGRESS) return;
    relayed += 1;
    lastSentAt = Date.now();
    if (progress.total !== undefined) lastTotal = progress.total;
    onProgress(progress);
  };
  const flush = () => {
    timer = undefined;
    const next = pending;
    pending = undefined;
    if (next) send(next);
  };
  const onprogress = (update: { progress: number; total?: number; message?: string }) => {
    if (relayed >= MAX_RELAYED_PROGRESS) return;
    if (!Number.isFinite(update.progress) || update.progress <= last) return;
    last = update.progress;
    const progress: UpstreamProgress = { progress: update.progress };
    const total = update.total;
    if (typeof total === 'number' && Number.isFinite(total) && total >= update.progress && total >= lastTotal) {
      progress.total = total;
    }
    if (typeof update.message === 'string') progress.message = scrubUpstreamText(update.message, secrets);
    const wait = lastSentAt + intervalMs - Date.now();
    if (wait <= 0 && timer === undefined) {
      send(progress);
      return;
    }
    pending = progress;
    timer ??= setTimeout(flush, Math.max(0, wait));
  };
  const settle = () => {
    if (timer !== undefined) clearTimeout(timer);
    flush();
  };
  return { onprogress, settle };
}

/**
 * Invoke one upstream tool and return its raw result. A result with `isError: true` is returned,
 * not thrown; a JSON-RPC error from `tools/call` becomes `tool_error`. Everything the upstream sends
 * is capped at `maxResultBytes` (default `UPSTREAM_DEFAULTS.maxResultBytes`); an oversized result is
 * refused with `too_large`, never truncated, because a cut JSON-RPC message or `structuredContent`
 * cannot be presented as a faithful result. Aborting `signal` aborts the upstream HTTP request.
 */
export async function callTool(
  target: UpstreamTarget,
  call: { name: string; arguments?: Record<string, unknown> },
  options: ToolCallOptions = {},
): Promise<CallToolResult> {
  const maxResultBytes = options.maxResultBytes ?? UPSTREAM_DEFAULTS.maxResultBytes;
  if (!Number.isSafeInteger(maxResultBytes) || maxResultBytes <= 0) {
    throw new RangeError('maxResultBytes must be a positive integer');
  }
  const intervalMs = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new RangeError('progressIntervalMs must be a non-negative number');
  }
  const relay = options.onProgress
    ? progressRelay(options.onProgress, credentialSecrets(target.credential), intervalMs)
    : undefined;
  try {
    const { value } = await withUpstream(target, { ...options, maxResponseBytes: maxResultBytes }, (op) => {
      op.enterToolCall();
      return op.client.callTool(
        { name: call.name, arguments: call.arguments ?? {} },
        { signal: op.signal, timeout: op.remainingMs(), ...(relay ? { onprogress: relay.onprogress } : {}) },
      );
    });
    return withoutHopMeta(value);
  } finally {
    relay?.settle();
  }
}

export interface ContentCallOptions extends CallOptions {
  /**
   * Cap on every byte the upstream sends during the operation (handshake, notifications and the
   * answer). Past it the operation is refused with `too_large`; nothing is truncated.
   */
  maxResultBytes?: number;
}

function tooLargeContent(maxBytes: number): UpstreamError {
  return new UpstreamError(
    'too_large',
    `Upstream answer exceeded ${maxBytes} bytes and was discarded. Ask for less data, for example a narrower resource.`,
  );
}

/** One request to the upstream under the result byte cap; JSON-RPC errors become `protocol_error`. */
async function contentCall<T>(
  target: UpstreamTarget,
  options: ContentCallOptions,
  run: (op: Operation) => Promise<T>,
): Promise<T> {
  const maxResultBytes = options.maxResultBytes ?? UPSTREAM_DEFAULTS.maxResultBytes;
  if (!Number.isSafeInteger(maxResultBytes) || maxResultBytes <= 0) {
    throw new RangeError('maxResultBytes must be a positive integer');
  }
  const { value } = await withUpstream(
    target,
    { ...options, maxResponseBytes: maxResultBytes, tooLarge: tooLargeContent },
    run,
  );
  return value;
}

function missingCapability(what: string): UpstreamError {
  return new UpstreamError('protocol_error', `The upstream server no longer offers ${what}; refresh the connection`);
}

/** Read one upstream resource (`resources/read`) and return its raw result, capped. */
export function readResource(
  target: UpstreamTarget,
  uri: string,
  options: ContentCallOptions = {},
): Promise<ReadResourceResult> {
  return contentCall(target, options, (op) => {
    if (!op.client.getServerCapabilities()?.resources) throw missingCapability('resources');
    return op.client.request(
      { method: 'resources/read', params: { uri } },
      { signal: op.signal, timeout: op.remainingMs() },
    );
  });
}

/** Get one upstream prompt (`prompts/get`) with string arguments and return its raw result, capped. */
export function getPrompt(
  target: UpstreamTarget,
  name: string,
  args: Record<string, string>,
  options: ContentCallOptions = {},
): Promise<GetPromptResult> {
  return contentCall(target, options, (op) => {
    if (!op.client.getServerCapabilities()?.prompts) throw missingCapability('prompts');
    return op.client.request(
      { method: 'prompts/get', params: { name, arguments: args } },
      { signal: op.signal, timeout: op.remainingMs() },
    );
  });
}

/**
 * A `completion/complete` answer as an upstream may send it: the protocol caps `values` at 100, but
 * an over-long answer is read anyway (the result byte cap still bounds it) so the gateway can truncate
 * it instead of failing the whole completion.
 */
const LenientCompleteResult = z.looseObject({
  completion: z.looseObject({
    values: z.array(z.string()),
    total: z.number().optional(),
    hasMore: z.boolean().optional(),
  }),
});

/**
 * Ask the upstream for argument completions (`completion/complete`). An upstream that does not offer
 * completions answers no values, as the protocol allows. The answer is validated with
 * {@link LenientCompleteResult} rather than the SDK's own schema, so more than 100 values arrive for
 * the caller to truncate.
 */
export function completeArgument(
  target: UpstreamTarget,
  params: CompleteRequest['params'],
  options: ContentCallOptions = {},
): Promise<CompleteResult> {
  return contentCall(target, options, async (op) => {
    if (!op.client.getServerCapabilities()?.completions) return { completion: { values: [] } };
    const result = await op.client.request({ method: 'completion/complete', params }, LenientCompleteResult, {
      signal: op.signal,
      timeout: op.remainingMs(),
    });
    const { values, total, hasMore } = result.completion;
    return {
      completion: {
        values,
        ...(total === undefined ? {} : { total }),
        ...(hasMore === undefined ? {} : { hasMore }),
      },
    };
  });
}
