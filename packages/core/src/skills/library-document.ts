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

// Apply only after integrity verification. Keep source bytes in storage and use
// this same projection when building the MCP resource and when reading it.
export function libraryDocument(release: VerifiedRelease, bytes: Uint8Array): Uint8Array {
  const legacy = legacyPrefix(release);
  if (!legacy) return bytes;
  const header = new TextEncoder().encode('---\nname: ');
  const prefix = new TextEncoder().encode(`---\nname: ${legacy.prefix}${legacy.slug}\n`);
  if (bytes.length < prefix.length || !prefix.every((byte, i) => bytes[i] === byte)) return bytes;
  // Drop only the legacy prefix, so the name matches the served skill path. The SDK validates the
  // complete result.
  const cut = legacy.prefix.length;
  const result = new Uint8Array(bytes.length - cut);
  result.set(header);
  result.set(bytes.subarray(header.length + cut), header.length);
  return result;
}
