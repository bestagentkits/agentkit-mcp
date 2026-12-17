import type { CallToolResult } from '@modelcontextprotocol/server';
import { isRetryableCode } from './error-envelope.js';

/** Successful structured result: JSON in structuredContent plus the same JSON as text for older hosts. */
export function jsonResult<T extends Record<string, unknown>>(value: T): CallToolResult & { structuredContent: T } {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

/**
 * Machine-readable tool error with a remediation hint, plus optional extra machine-readable fields
 * (for example `retryAfter`). Never include secrets or stack traces. The body is the shared error
 * envelope (`tools/error-envelope.ts`): `retryable` is the caller's `extra.retryable` when given,
 * otherwise whether the code is one a later identical call can get past (a rate limit, an
 * unavailable gateway).
 */
export function toolError(
  code: string,
  message: string,
  remediation?: string,
  extra?: Record<string, string | number | boolean>,
): CallToolResult {
  const retryable = typeof extra?.retryable === 'boolean' ? extra.retryable : isRetryableCode(code);
  const body = { error: { ...extra, code, message, ...(remediation ? { remediation } : {}), retryable } };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}
