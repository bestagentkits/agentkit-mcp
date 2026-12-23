/**
 * Risk classes for upstream tools. `unknown` is the fail-closed class: anything the gateway
 * cannot classify is treated like a write for policy defaults.
 */
export type ToolRisk = 'read' | 'write' | 'destructive' | 'unknown';

export const TOOL_RISKS: readonly ToolRisk[] = ['read', 'write', 'destructive', 'unknown'];

/** The MCP tool annotations the classifier reads. Every field is an untrusted upstream hint. */
export interface ToolAnnotationHints {
  readOnlyHint?: unknown;
  destructiveHint?: unknown;
}

export interface RiskClassification {
  risk: ToolRisk;
  /**
   * True when the class rests only on an upstream self-declaration that the gateway has not
   * verified (for example `readOnlyHint: true`). Hinted `read` still allows automatic invocation
   * by default, but surfaces and audits should show it as unverified.
   */
  hinted: boolean;
}

export function isToolRisk(value: unknown): value is ToolRisk {
  return typeof value === 'string' && (TOOL_RISKS as readonly string[]).includes(value);
}

/**
 * Classifies a tool from its MCP annotations. Pure and deterministic.
 *
 * Annotations are untrusted hints from the upstream server, so they may only make a tool look
 * more dangerous, never prove it safe:
 * - `destructiveHint: true` gives `destructive`, whatever else is declared.
 * - `readOnlyHint: true` without `destructiveHint: true` gives `read`, marked `hinted`.
 * - Anything else (missing, malformed, non-boolean or `readOnlyHint: false` alone) gives
 *   `unknown`, which policy defaults treat like a write.
 *
 * Only a literal boolean `true`/`false` counts; strings such as `"true"` are ignored.
 */
export function classifyToolRisk(annotations: ToolAnnotationHints | null | undefined): RiskClassification {
  if (!annotations || typeof annotations !== 'object') return { risk: 'unknown', hinted: false };
  // A destructive claim only raises caution, so it needs no verification flag.
  if (annotations.destructiveHint === true) return { risk: 'destructive', hinted: false };
  if (annotations.readOnlyHint === true) return { risk: 'read', hinted: true };
  return { risk: 'unknown', hinted: false };
}

/** Parses the `catalog_tools.annotations` JSON column; malformed JSON classifies as unknown. */
export function parseAnnotations(json: string | null | undefined): ToolAnnotationHints | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as ToolAnnotationHints) : null;
  } catch {
    return null;
  }
}

/**
 * What a call of the tool does, as its audit record names it: the stored class when it is certain,
 * else what the annotations declare. It only describes a call and never decides one, so a tool that
 * says it is not read-only counts as `write` here, while {@link classifyToolRisk} keeps it `unknown`.
 */
export function toolEffect(annotations: ToolAnnotationHints | null | undefined, stored?: string): ToolRisk {
  const risk = isToolRisk(stored) && stored !== 'unknown' ? stored : classifyToolRisk(annotations).risk;
  return risk === 'unknown' && annotations?.readOnlyHint === false ? 'write' : risk;
}

/** Failures after which nobody can say whether the request was carried out. */
const NO_CLEAR_ANSWER: readonly string[] = [
  'timeout',
  'cancelled',
  'transport_error',
  'protocol_error',
  'upstream_unavailable',
  'internal_error',
];

/**
 * True when a failed call of the gateway's own API tools may still have made its change: it is no
 * read, a request was sent, and no answer, a server error or an answer the gateway could not read
 * came back.
 */
export function mayHaveChanged(call: { effect: unknown; sent: number; code: string; status: number | null }): boolean {
  if (call.effect === 'read' || call.sent === 0) return false;
  const answered = call.status !== null && call.status >= 200 && call.status < 300;
  return NO_CLEAR_ANSWER.includes(call.code) || answered || (call.status ?? 0) >= 500;
}
