import type { ServerContext } from '@modelcontextprotocol/server';
import { issueTraceId } from '../../apivault/execution-adapter.js';
import type { ChainKind } from '../../apivault/history.js';
import { type AttributeValue, type Span, type Trace, traceOf } from '../../telemetry/tracer.js';

/**
 * Call-chain correlation (ADR 0046). A tool call made inside another gateway operation (an
 * `api_call_batch` item, a Code Mode SDK call, a function's nested call, a workflow step, a history
 * replay) runs under a chain: one stable trace id for every call of the chain, one span id naming the
 * chain itself, and its parent (the enclosing chain, or the request's root span). With telemetry on
 * the chain is a real span of the request's trace, so its calls nest under it in the exported
 * waterfall; with telemetry off the ids are issued here, so history rows still correlate. Ids and
 * fixed labels only: a chain never carries an argument, a result, a URL or a credential.
 *
 * The chain travels with the request object a nested call is handed (`stepRequest` copies it), so
 * the runners need not thread it through every signature.
 */
export interface CallChain {
  kind: ChainKind;
  /** The server-issued id of the batch, run, function call, workflow run or replayed history entry. */
  id: string;
  /** W3C trace id every call of the chain records (32 hex). */
  traceId: string;
  /** The chain's own span id (16 hex). */
  spanId: string;
  /** The enclosing chain's span, or the request's root span; null when telemetry is off at the top. */
  parentSpanId: string | null;
  /** The chain's span when telemetry is on and the per-trace cap left room for it. */
  span: Span | undefined;
}

/** An open chain: its ids, the request its nested calls take, and the end of its span. */
export interface OpenChain {
  chain: CallChain;
  request: ServerContext;
  end(status: 'ok' | 'error', outcome?: string): void;
}

const chains = new WeakMap<object, CallChain>();

/** A random span id (8 bytes as hex), for a call or chain recorded without a span. */
export function issueSpanId(): string {
  return issueTraceId().slice(0, 16);
}

/** The chain a request object carries, if any. */
export function chainOf(request: object | undefined): CallChain | undefined {
  return request ? chains.get(request) : undefined;
}

/** Make `derived` (a copy of a request, such as a step's) carry the chain `source` carries. */
export function inheritChain(source: object, derived: object): void {
  const chain = chains.get(source);
  if (chain) chains.set(derived, chain);
}

/** A copy of the request that carries `chain`: every property reads through to the original. */
export function withChain(request: ServerContext, chain: CallChain): ServerContext {
  const carried = new Proxy(request, {
    get: (target, prop) => {
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  chains.set(carried, chain);
  return carried;
}

const SPAN_NAME: Record<ChainKind, string> = {
  batch: 'api_call_batch',
  code_run: 'code run',
  function_call: 'function call',
  workflow_run: 'workflow run',
  replay: 'history replay',
};

/** The trace id of the request's trace, when telemetry is on. */
function traceIdOf(trace: Trace | undefined): string | undefined {
  return trace?.root.context()?.traceId;
}

/**
 * Open a chain under the request (and under the chain the request already carries, if any). The
 * returned request is the one the chain's nested calls must be handed. `end` ends its span once.
 */
export function openChain(
  request: ServerContext,
  kind: ChainKind,
  id: string,
  attributes: Record<string, AttributeValue> = {},
): OpenChain {
  const trace = traceOf(request.http?.authInfo);
  const parent = chainOf(request);
  const span = trace?.startSpan(
    SPAN_NAME[kind],
    'internal',
    { 'gateway.chain.kind': kind, ...attributes },
    parent?.span,
  );
  const context = span?.context();
  const chain: CallChain = {
    kind,
    id,
    traceId: context?.traceId ?? parent?.traceId ?? traceIdOf(trace) ?? issueTraceId(),
    spanId: context?.spanId ?? issueSpanId(),
    parentSpanId: parent?.spanId ?? trace?.root.context()?.spanId ?? null,
    span,
  };
  let ended = false;
  return {
    chain,
    request: withChain(request, chain),
    end(status, outcome) {
      if (ended) return;
      ended = true;
      if (outcome !== undefined) span?.setAttribute('gateway.outcome', outcome);
      span?.end(status);
    },
  };
}
