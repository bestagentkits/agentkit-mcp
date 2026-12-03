import { canonicalJson } from '../policy/canonical-json.js';

/** The security-relevant parts of an upstream tool definition. */
export interface FingerprintInput {
  name: string;
  description?: string | undefined;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

/**
 * Stable identity of a tool definition: `sha256:<hex>` over the canonical JSON (sorted keys, no
 * whitespace) of name, description, input/output schema and annotations. Missing fields hash as
 * `null`, so key order or an absent-versus-undefined field never changes the fingerprint, while any
 * change to wording, schema or hints does.
 */
export async function toolFingerprint(tool: FingerprintInput): Promise<string> {
  const material = canonicalJson({
    name: tool.name,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations ?? null,
  });
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material)));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
