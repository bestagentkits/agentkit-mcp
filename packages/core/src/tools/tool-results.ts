import type { CallToolResult } from '@modelcontextprotocol/server';

/** Successful structured result: JSON in structuredContent plus the same JSON as text for older hosts. */
export function jsonResult<T extends Record<string, unknown>>(value: T): CallToolResult & { structuredContent: T } {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

/**
 * Machine-readable tool error with a remediation hint, plus optional extra machine-readable fields
 * (for example `retryAfter`). Never include secrets or stack traces.
 */
export function toolError(
  code: string,
  message: string,
  remediation?: string,
  extra?: Record<string, string | number | boolean>,
): CallToolResult {
  const body = { error: { ...extra, code, message, ...(remediation ? { remediation } : {}) } };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}
