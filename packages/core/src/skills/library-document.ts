import { splitIdentity } from '../skillx/identity.js';
import type { VerifiedRelease } from '../skillx/verify.js';

/** The legacy name prefix a release's SKILL.md may carry, or undefined when none is projected. */
function legacyPrefix(release: VerifiedRelease): { publisher: string; slug: string; prefix: string } | undefined {
  const { publisher, slug } = splitIdentity(release.identity);
  // `@bestagentkits/<slug>` public releases keep the `ak:<slug>` command name.
  if (release.provider === 'skillx' && publisher === 'bestagentkits') return { publisher, slug, prefix: 'ak:' };
  // `@agentkit/<slug>` kit releases come from `kits/<kit>/skills/ak-<slug>`, named `ak-<slug>`.
  if (release.provider === 'kit' && publisher === 'agentkit') return { publisher, slug, prefix: 'ak-' };
  return undefined;
}

// MCP metadata values must be strings. Keep the kit's two workflow lists as literal YAML text
// so hosts can still read both relationships without changing examples in the Markdown body.
function projectKitWorkflow(bytes: Uint8Array): Uint8Array {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return bytes;
  }
  const end = text.indexOf('\n---\n', 4);
  if (end < 0) return bytes;
  const header = text.slice(0, end);
  const workflow =
    /\nmetadata:\n(?: {2}[\w-]+: [^\n]*\n)* {2}workflow:(?=\n {4}follows: \[[^\n]*\]\n {4}precedes: \[[^\n]*\](?:\n\S|$))/;
  const projected = header.replace(workflow, '$& |-');
  return projected === header ? bytes : new TextEncoder().encode(projected + text.slice(end));
}

// Apply only after integrity verification. Keep source bytes in storage and use
// this same projection when building the MCP resource and when reading it.
export function libraryDocument(release: VerifiedRelease, bytes: Uint8Array): Uint8Array {
  const legacy = legacyPrefix(release);
  if (!legacy) return bytes;
  const header = new TextEncoder().encode('---\nname: ');
  const prefix = new TextEncoder().encode(`---\nname: ${legacy.prefix}${legacy.slug}\n`);
  if (bytes.length < prefix.length || !prefix.every((byte, i) => bytes[i] === byte)) return bytes;
  // Match the served skill path. The SDK still validates the complete result.
  const cut = legacy.prefix.length;
  const result = new Uint8Array(bytes.length - cut);
  result.set(header);
  result.set(bytes.subarray(header.length + cut), header.length);
  return release.provider === 'kit' ? projectKitWorkflow(result) : result;
}
