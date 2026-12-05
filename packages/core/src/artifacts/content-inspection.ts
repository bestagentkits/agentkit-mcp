import { isJsonSyntax } from './json-syntax.js';

/**
 * Content inspection of artifact bytes against their declared type. The gateway never trusts a
 * declared MIME type or filename: it reads the leading bytes (magic numbers) and decides.
 *
 * - Executable content (ELF, PE, Mach-O, Java class, WebAssembly, DEX, `#!` scripts) is refused
 *   whatever the declared type, and its bytes are not kept.
 * - Archives and containers (zip and the formats built on it, gzip, bzip2, xz, zstd, 7z, rar, tar,
 *   cab, ar, rpm, OLE compound files) are quarantined: kept for the owner to see and delete, never
 *   served. Archives are never opened or decompressed, so an archive bomb is never expanded.
 * - Active markup (HTML, SVG, XML, scripts) is quarantined whatever the declared type.
 * - Otherwise the bytes must match the declared type, or the artifact is quarantined as a mismatch.
 *
 * Inspection is bounded in memory whatever the artifact size: text is decoded and checked one chunk
 * at a time, and JSON is checked by a streaming syntax validator, so no whole-file string or parsed
 * value is ever built beside the bytes themselves.
 */

/** MIME types an artifact may declare. Active types (HTML, SVG, JavaScript) are not among them. */
export const ARTIFACT_MIME_TYPES = [
  'application/json',
  'application/octet-stream',
  'application/pdf',
  'application/gzip',
  'application/x-tar',
  'application/zip',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/csv',
  'text/markdown',
  'text/plain',
] as const;
export type ArtifactMimeType = (typeof ARTIFACT_MIME_TYPES)[number];

export function isArtifactMimeType(value: string): value is ArtifactMimeType {
  return (ARTIFACT_MIME_TYPES as readonly string[]).includes(value);
}

export type QuarantineReason = 'archive' | 'active_content' | 'mime_mismatch';

export type InspectionVerdict =
  | { verdict: 'accept' }
  | { verdict: 'refuse'; reason: 'executable' }
  | { verdict: 'quarantine'; reason: QuarantineReason };

type Sniffed =
  | { kind: 'executable' }
  | { kind: 'archive' }
  | { kind: 'binary'; type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'application/pdf' }
  | { kind: 'text'; markup: boolean }
  | { kind: 'unknown' };

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

const EXECUTABLE_SIGNATURES: readonly (readonly number[])[] = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  ascii('MZ'), // PE / DOS
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32, little-endian
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64, little-endian
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal or Java class
  [0x00, 0x61, 0x73, 0x6d], // WebAssembly
  ascii('dex\n'), // Android DEX
  ascii('#!'), // script with an interpreter line
];

const ARCHIVE_SIGNATURES: readonly (readonly number[])[] = [
  [0x50, 0x4b, 0x03, 0x04], // zip (also docx, xlsx, jar, apk)
  [0x50, 0x4b, 0x05, 0x06], // empty zip
  [0x50, 0x4b, 0x07, 0x08], // spanned zip
  [0x1f, 0x8b], // gzip
  ascii('BZh'), // bzip2
  [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], // xz
  [0x28, 0xb5, 0x2f, 0xfd], // zstd
  [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], // 7z
  ascii('Rar!\x1a\x07'), // rar
  ascii('MSCF'), // cab
  ascii('!<arch>'), // ar (deb)
  [0xed, 0xab, 0xee, 0xdb], // rpm
  [0x04, 0x22, 0x4d, 0x18], // lz4
  [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], // OLE compound file (msi, legacy Office)
];

/** Markup a browser or viewer could run, recognized by its opening. */
const MARKUP_OPENINGS = ['<!doctype', '<html', '<head', '<body', '<script', '<svg', '<?xml', '<iframe', '<object'];

/** Bytes decoded per step: inspection never holds more of an artifact as text than this. */
export const INSPECTION_CHUNK_BYTES = 64 * 1024;
/** Characters of leading text searched for markup. */
const MARKUP_HEAD_CHARS = 4096;

/**
 * Valid UTF-8 without binary control characters is text. Decoded one chunk at a time with a
 * streaming decoder, so a large artifact never becomes one string; only the first
 * {@link MARKUP_HEAD_CHARS} characters are kept, to look for markup.
 */
function sniffText(bytes: Uint8Array): Sniffed {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let head = '';
  try {
    for (let offset = 0; offset < bytes.length; offset += INSPECTION_CHUNK_BYTES) {
      const end = Math.min(offset + INSPECTION_CHUNK_BYTES, bytes.length);
      const text = decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.length });
      // NUL or other C0 controls besides tab, newline, form feed and carriage return mean binary data.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: detecting control characters is the point.
      if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(text)) return { kind: 'unknown' };
      // One character beyond the head, for a byte order mark the slice below drops.
      if (head.length <= MARKUP_HEAD_CHARS) head += text.slice(0, MARKUP_HEAD_CHARS + 1 - head.length);
    }
  } catch {
    return { kind: 'unknown' };
  }
  const opening = head
    .replace(/^\uFEFF/, '')
    .slice(0, MARKUP_HEAD_CHARS)
    .trimStart()
    .toLowerCase();
  const markup = MARKUP_OPENINGS.some((tag) => opening.startsWith(tag)) || opening.includes('<script');
  return { kind: 'text', markup };
}

function sniff(bytes: Uint8Array): Sniffed {
  if (EXECUTABLE_SIGNATURES.some((signature) => startsWith(bytes, signature))) return { kind: 'executable' };
  if (ARCHIVE_SIGNATURES.some((signature) => startsWith(bytes, signature))) return { kind: 'archive' };
  if (startsWith(bytes, ascii('ustar'), 257)) return { kind: 'archive' };
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: 'binary', type: 'image/png' };
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { kind: 'binary', type: 'image/jpeg' };
  if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))) {
    return { kind: 'binary', type: 'image/gif' };
  }
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) {
    return { kind: 'binary', type: 'image/webp' };
  }
  if (startsWith(bytes, ascii('%PDF-'))) return { kind: 'binary', type: 'application/pdf' };
  return sniffText(bytes);
}

const TEXT_TYPES: ReadonlySet<ArtifactMimeType> = new Set(['text/plain', 'text/csv', 'text/markdown']);
const ARCHIVE_TYPES: ReadonlySet<ArtifactMimeType> = new Set([
  'application/zip',
  'application/gzip',
  'application/x-tar',
]);

/** Decide what happens to `bytes` declared as `declared`. */
export function inspectContent(bytes: Uint8Array, declared: ArtifactMimeType): InspectionVerdict {
  const sniffed = sniff(bytes);
  if (sniffed.kind === 'executable') return { verdict: 'refuse', reason: 'executable' };
  if (sniffed.kind === 'archive') return { verdict: 'quarantine', reason: 'archive' };
  if (sniffed.kind === 'text' && sniffed.markup) return { verdict: 'quarantine', reason: 'active_content' };
  const mismatch = { verdict: 'quarantine', reason: 'mime_mismatch' } as const;
  if (declared === 'application/octet-stream') return { verdict: 'accept' };
  if (ARCHIVE_TYPES.has(declared)) return mismatch;
  if (TEXT_TYPES.has(declared)) return sniffed.kind === 'text' ? { verdict: 'accept' } : mismatch;
  if (declared === 'application/json') {
    // Checked as a stream of chunks in constant memory, never parsed into a value.
    return sniffed.kind === 'text' && isJsonSyntax(bytes, INSPECTION_CHUNK_BYTES) ? { verdict: 'accept' } : mismatch;
  }
  return sniffed.kind === 'binary' && sniffed.type === declared ? { verdict: 'accept' } : mismatch;
}
