import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  type HistoryEntryInput,
  type HistoryOutcome,
  type HistoryPayload,
  historyInsert,
  payloadsEnabled,
  sealHistoryPayload,
} from '../../apivault/history.js';
import type { AuditEvent } from '../../audit/audit.js';
import { logFailure } from '../../observability/log-line.js';
import type { GatewayContext } from './context.js';

/** What a REST call's history row knows beyond its audit event. */
export interface CallHistoryFacts {
  base: Omit<HistoryEntryInput, 'outcome' | 'at' | 'id'>;
  /** The HTTP status the upstream answered, when it answered. */
  status?: number;
  /** The call's request and answer, offered for the payload history (kept only on opt-in). */
  payload?: HistoryPayload;
  /** The credential values to scrub from the payload. */
  secrets?: readonly string[];
}

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/**
 * Write the history row of one REST call outcome (ADR 0036), from its audit event and the facts the
 * call path knows. Best effort, like the audit sink's `record`: a failure is logged and never
 * changes the call's answer. A payload is kept only for a call that reached the upstream, in a
 * collection whose owner opted in; reading that setting is the only extra query, and only then.
 */
export async function recordCallHistory(
  ctx: GatewayContext,
  event: Omit<AuditEvent, 'action'>,
  facts: CallHistoryFacts,
): Promise<void> {
  try {
    const detail = event.detail ?? {};
    const id = crypto.randomUUID();
    let payload: string | null = null;
    if (facts.payload && (await payloadsEnabled(ctx.db, facts.base.owner, facts.base.connectionId))) {
      payload = await sealHistoryPayload(
        ctx.vault,
        facts.base.owner,
        facts.base.connectionId,
        id,
        facts.payload,
        facts.secrets ?? [],
      );
    }
    const outcome: HistoryOutcome =
      event.outcome === 'allowed' ? 'success' : (event.outcome as Exclude<AuditEvent['outcome'], 'allowed'>);
    await historyInsert(ctx.db, {
      ...facts.base,
      id,
      at: ctx.now(),
      outcome,
      reason: str(detail.reason),
      errorCode: str(detail.code),
      status: facts.status ?? null,
      durationMs: num(detail.durationMs),
      argsDigest: str(detail.argsDigest) ?? facts.base.argsDigest ?? null,
      approvalId: str(detail.approvalId) ?? null,
      outcomeUnknown: detail.outcomeUnknown === true,
      payload,
    }).run();
  } catch (error) {
    logFailure('gateway.apivault', 'history_write_failed', error, { connectionId: facts.base.connectionId });
  }
}

/** The HTTP status a REST tool result carries: its `structuredContent.status`, or its error's `status`. */
export function resultStatus(result: CallToolResult): number | undefined {
  const structured = result.structuredContent as { status?: unknown } | undefined;
  if (typeof structured?.status === 'number') return structured.status;
  const text = result.content?.[0];
  if (text?.type !== 'text') return undefined;
  try {
    const parsed = JSON.parse(text.text) as { error?: { status?: unknown } };
    return typeof parsed.error?.status === 'number' ? parsed.error.status : undefined;
  } catch {
    return undefined;
  }
}

/** The answer a caller received, as offered to the payload history. */
export function resultPayload(result: CallToolResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.[0];
  if (text?.type !== 'text') return null;
  try {
    return JSON.parse(text.text);
  } catch {
    return text.text;
  }
}
