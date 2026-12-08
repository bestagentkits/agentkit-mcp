import { canonicalJson } from '../policy/canonical-json.js';

/** The security-relevant parts of an upstream tool definition. */
export interface FingerprintInput {
  name: string;
  /** Top-level display title; the annotations title is covered by `annotations`. */
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

/**
 * Stable identity of a tool definition: `sha256:<hex>` over the canonical JSON (sorted keys, no
 * whitespace) of every model-visible field: name, title, description, input/output schema and
 * annotations. Missing fields hash as `null`, so key order or an absent-versus-undefined field never
 * changes the fingerprint, while any change to wording, schema or hints does. `title` joins the
 * material only when the tool has one, so fingerprints of title-less tools (and the approvals bound
 * to them) are unchanged by its addition.
 */
export async function toolFingerprint(tool: FingerprintInput): Promise<string> {
  const material = canonicalJson({
    name: tool.name,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations ?? null,
    ...(typeof tool.title === 'string' ? { title: tool.title } : {}),
  });
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material)));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The first 8 hex characters of SHA-256 over a tool name. Stored as `catalog_tools.name_hash`, it
 * ends the tool's hashed direct alias, so a call can find the tool by an index lookup.
 */
export async function toolNameHash(toolName: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(toolName)));
  return Array.from(digest.subarray(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
