import { type SwarmError, swarmError } from '@agentkit-mcp/swarm';
import type { AssistantMessage, AssistantMessageEvent, Provider, TranscriptContext } from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { CallOutcome } from './ledger.js';
import { type CatalogModel, settledCost, toUsage, type WorstCase, worstCase } from './models.js';

export interface Meter {
  /** The id of a granted reservation, or null when the attempt must stop. `stop` ends what it waits for. */
  begin(worst: WorstCase, stop?: AbortSignal): Promise<string | null>;
  settle(callId: string, outcome: CallOutcome): Promise<void>;
  /** The model gave this answer to a request that showed it `context`. Called before anyone sees it. */
  answered(context: TranscriptContext, answer: AssistantMessage): Promise<void>;
  /** The provider refused the request without charge. It may be asked again, but not before `atLeastMs`. */
  refused(status: 402 | 429, error: SwarmError, atLeastMs: number): void;
  /** The attempt ends with this error. */
  fail(error: SwarmError): void;
}

/** Sees one answer as it is written. Neither call may wait or decide anything. */
export interface AnswerWatch {
  partial(answer: AssistantMessage): void;
  /** Null when the request ended without an answer. */
  end(answer: AssistantMessage | null): void;
}

type Send = Provider['streamSimple'];

/** Fixed text: it carries no provider output and does not read as something to retry. */
const STOPPED = 'Stopped by the runtime';

/** Pi 1.10 calls atob on the JWT payload to find its account header. Normalize that copy only. */
function codexRequest(access: string, send: typeof fetch) {
  const parts = access.split('.');
  if (parts[1]) parts[1] = parts[1].replaceAll('-', '+').replaceAll('_', '/');
  const request: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== 'https://chatgpt.com/backend-api/codex/responses') throw new Error('Unexpected Codex destination');
    const headers = new Headers(init?.headers);
    // The bearer must be byte-for-byte the signed token returned by OpenAI.
    headers.set('authorization', `Bearer ${access}`);
    return send(input, { ...init, headers, redirect: 'manual' });
  };
  // Auto transport could send the internal copy over a WebSocket or retry within a reservation.
  return { apiKey: parts.join('.'), transport: 'sse' as const, fetch: request };
}

/**
 * Reserves before every provider request and settles after it. A request goes out at most once, and
 * nothing the provider says about a failure is passed on. Providers may use a tool call id again, in
 * the same answer or a later one, so every call gets an id of the runtime's own: whatever is stored
 * under a call id, here or in Pi, then belongs to one call.
 */
export function meteredProvider(
  inner: Provider,
  options: {
    entry: CatalogModel;
    meter: Meter;
    /** A summary never sees live tools or enters the answer/acknowledgment path. */
    compact?: boolean;
    canSend?: () => boolean | Promise<boolean>;
    personalKey?: () => Promise<string | null>;
    /** Follow the answer of a request that went out, with the reasoning effort that was asked for. */
    watch?: (context: TranscriptContext, effort: string | null) => AnswerWatch;
    /** Resolve tools that may change mid-session before reserving their input tokens. */
    prepare?: (context: TranscriptContext, signal?: AbortSignal) => Promise<TranscriptContext>;
    timeoutMs: number;
    fetch?: typeof fetch | undefined;
    /** What this provider wants with every request. */
    headers?: () => Promise<Record<string, string>>;
  },
): Provider {
  const { entry, meter, timeoutMs } = options;
  const metered =
    (send: Send): Send =>
    (model, original, own) => {
      const out = createAssistantMessageEventStream();
      const end = (reason: 'error' | 'aborted') => {
        const error = stoppedMessage(model, reason);
        out.push({ type: 'error', reason, error });
        out.end(error);
      };
      const work = async () => {
        // Never cache a personal key across turns or fall back to operator credentials on revocation.
        const key = options.personalKey
          ? await cutOff(Math.min(timeoutMs, 10_000), own?.signal, options.personalKey).catch(() => null)
          : null;
        const codex = model.api === 'openai-codex-responses';
        if ((options.personalKey || codex) && !key) {
          if (own?.signal?.aborted) return end('aborted');
          meter.fail(swarmError('credential_missing', 'The personal model key is unavailable'));
          return end('error');
        }
        const headers = { ...own?.headers, ...(await options.headers?.()) };
        const context = options.prepare && !options.compact ? await options.prepare(original, own?.signal) : original;
        if (own?.signal?.aborted) return end('aborted');
        const callId = await meter.begin(worstCase(entry, context), own?.signal);
        if (!callId) return end('error');
        if ((await options.canSend?.()) === false || own?.signal?.aborted) {
          await meter.settle(callId, { status: 'unsent' });
          return end('aborted');
        }
        const startedAt = Date.now();
        const named = ownCallIds();
        const quietly = <T>(look: () => T): T | undefined => {
          try {
            return look();
          } catch {
            return undefined; // Only the owner's view is at stake.
          }
        };
        const watch = quietly(() => options.watch?.(original, own?.reasoning ?? null));
        let sent: AbortSignal | undefined;
        const reply = { status: null as number | null, retryAfterMs: 0, error: '' };
        const answer = await cutOff(timeoutMs, own?.signal, async (signal) => {
          sent = signal;
          const source = send(model, context, {
            ...own,
            ...(codex && key
              ? codexRequest(key, options.fetch ?? fetch)
              : { ...(key && { apiKey: key }), ...(options.fetch && { fetch: options.fetch }) }),
            headers,
            signal,
            timeoutMs,
            maxRetries: 0,
            maxTokens: entry.model.maxTokens,
            onResponse: (response) => {
              reply.status = response.status;
              reply.retryAfterMs = delayIn(response.headers['retry-after']);
            },
          });
          for await (const event of source) {
            if (signal.aborted) return null;
            if (event.type === 'done') return { ...event, message: named(event.message) };
            if (event.type === 'error') {
              reply.error = event.error.errorMessage ?? '';
              return null;
            }
            out.push(renamed(event, named));
            quietly(() => watch?.partial(event.partial));
          }
          return null;
        }).catch(() => null);
        quietly(() => watch?.end(answer?.message ?? null));
        if (answer) {
          const { usage, responseModel } = answer.message;
          await meter.settle(
            callId,
            usage.totalTokens > 0
              ? {
                  status: 'settled',
                  actualMicros: settledCost(entry, usage, startedAt, Date.now()),
                  usage: toUsage(usage, responseModel),
                }
              : { status: 'unknown' },
          );
          if (!options.compact) await meter.answered(context, answer.message);
          out.push(answer);
          out.end(answer.message);
          return;
        }
        // Only a request the provider refused is known to cost nothing.
        const { status } = reply;
        const isFree = status !== null && status >= 400 && status < 500 && status !== 408;
        await meter.settle(
          callId,
          isFree ? { status: 'unsent', ...(status === 429 && { http429: true as const }) } : { status: 'unknown' },
        );
        if (own?.signal?.aborted) return end('aborted');
        const error = failure(reply, sent?.aborted === true);
        // Too many requests or an empty account: both can pass without a change to the request.
        if (status === 429 || status === 402) meter.refused(status, error, reply.retryAfterMs);
        else meter.fail(error);
        end('error');
      };
      work()
        .catch(() => {
          meter.fail(swarmError('internal', 'The model call failed inside the runtime'));
          end('error');
        })
        // Nothing can be stored once the object was reset. The next instance accounts for the call.
        .catch(() => {});
      return out;
    };
  return {
    ...inner,
    stream: metered((model, context, own) => inner.stream(model, context, own)) as Provider['stream'],
    streamSimple: metered((model, context, own) => inner.streamSimple(model, context, own)),
  };
}

/** Replaces the call ids of one answer, the same way in each of its events. */
function ownCallIds(): (message: AssistantMessage) => AssistantMessage {
  const ids: string[] = [];
  const idAt = (index: number) => {
    ids[index] ??= `call_${crypto.randomUUID().replaceAll('-', '')}`;
    return ids[index];
  };
  return (message) => ({
    ...message,
    content: message.content.map((part, index) => (part.type === 'toolCall' ? { ...part, id: idAt(index) } : part)),
  });
}

function renamed(
  event: Exclude<AssistantMessageEvent, { type: 'done' | 'error' }>,
  named: (message: AssistantMessage) => AssistantMessage,
): AssistantMessageEvent {
  const partial = named(event.partial);
  if (event.type !== 'toolcall_end') return { ...event, partial };
  const part = partial.content[event.contentIndex];
  return { ...event, partial, toolCall: part?.type === 'toolCall' ? part : event.toolCall };
}

function stoppedMessage(model: Parameters<Send>[0], reason: 'error' | 'aborted'): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: reason,
    errorMessage: STOPPED,
    timestamp: Date.now(),
  };
}

function failure({ status, error }: { status: number | null; error: string }, timedOut: boolean): SwarmError {
  if (status === 402) return swarmError('provider_quota', 'The account at the model provider is out of credit');
  if (status === 429 && /quota|balance|billing|usage limit/i.test(error)) {
    return swarmError('provider_quota', 'The account at the model provider has no quota left');
  }
  if (status === 429) return swarmError('provider_rate_limited', 'The model provider is limiting requests');
  if (timedOut || status === 408) return swarmError('provider_timeout', 'The model provider did not answer in time');
  if (status !== null && status >= 400 && status < 500) {
    return swarmError('provider_denied', 'The model provider refused the request');
  }
  return swarmError('provider_unavailable', 'The model provider failed before it finished its answer');
}

/** The wait that a `Retry-After` header asks for, in seconds or as a date; 0 when it names none. */
function delayIn(header: string | undefined): number {
  if (!header) return 0;
  const seconds = Number(header);
  const ms = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1_000;
  return Math.max(ms || 0, 0);
}

/**
 * The result of `work`, or null once the outer signal fires or the time is up, even when `work`
 * ignores both. The timer never outlives the work, so it does not keep an idle object in memory.
 */
export async function cutOff<T>(
  limitMs: number,
  outer: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  if (outer?.aborted) return null;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const timer = setTimeout(stop, limitMs);
  outer?.addEventListener('abort', stop, { once: true });
  const aborted = new Promise<null>((resolve) => {
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  const running = work(signal).catch((error: unknown) => {
    if (signal.aborted) return null;
    throw error;
  });
  try {
    return await Promise.race([running, aborted]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', stop);
  }
}
