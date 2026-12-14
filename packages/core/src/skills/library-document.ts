import { splitIdentity } from '../skillx/identity.js';
import type { VerifiedRelease } from '../skillx/verify.js';

// Apply only after integrity verification. Keep source bytes in storage and use
// this same projection when building the MCP resource and when reading it.
export function libraryDocument(release: VerifiedRelease, bytes: Uint8Array): Uint8Array {
  const { publisher, slug } = splitIdentity(release.identity);
  if (release.provider !== 'skillx' || publisher !== 'bestagentkits') return bytes;
  const header = new TextEncoder().encode('---\nname: ');
  const prefix = new TextEncoder().encode(`---\nname: ak:${slug}\n`);
  if (!prefix.every((byte, i) => bytes[i] === byte)) return bytes;
  // Drop only the legacy command prefix. The SDK validates the complete result.
  const result = new Uint8Array(bytes.length - 3);
  result.set(header);
  result.set(bytes.subarray(header.length + 3), header.length);
  return result;
}
