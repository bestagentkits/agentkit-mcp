import type { CallToolResult } from '@modelcontextprotocol/server';

/** Successful structured result: JSON in structuredContent plus the same JSON as text for older hosts. */
export function jsonResult<T extends Record<string, unknown>>(value: T): CallToolResult & { structuredContent: T } {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

/** Machine-readable tool error with a remediation hint. Never include secrets or stack traces. */
export function toolError(code: string, message: string, remediation?: string): CallToolResult {
  const body = { error: { code, message, ...(remediation ? { remediation } : {}) } };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}
