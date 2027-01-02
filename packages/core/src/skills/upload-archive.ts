/**
 * A bounded zip reader and a store-only zip writer for uploaded skills. An upload is untrusted: the
 * reader takes only plain stored or deflated files, refuses encryption, zip64 and links, checks every
 * name with the `agentkit.skill-tree/v1` path rules, and counts the bytes it inflates itself rather
 * than trusting the sizes the archive declares.
 */
import { isNoisePath, validateTreePath } from '../skillx/skill-tree.js';

export interface ArchiveFile {
  path: string;
  bytes: Uint8Array;
  /** Set when the file is over the per-file limit; its bytes are not kept. */
  oversize?: true;
}

export interface ArchiveLimits {
  /** Most files kept from one archive. */
  maxFiles: number;
  /** Largest single file kept, inflated. */
  maxFileBytes: number;
  /** Most inflated bytes kept from one archive. */
  maxTotalBytes: number;
}

/** Why an archive or one of its entries is refused; the message is safe to show. */
export class ArchiveError extends Error {
  override name = 'ArchiveError';
  constructor(
    readonly code: 'not_a_zip' | 'unsupported' | 'unsafe_path' | 'too_large' | 'corrupt',
    message: string,
  ) {
    super(message);
  }
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
/** Directory entries and noise count too, so a zip of millions of empty entries is refused early. */
const ENTRY_SLACK = 4;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Metadata folders and files archivers add; dropped without a word. */
function isArchiveNoise(path: string): boolean {
  const segments = path.split('/');
  return (
    segments.includes('__MACOSX') ||
    segments.includes('node_modules') ||
    (segments.at(-1) ?? '').startsWith('._') ||
    isNoisePath(path)
  );
}

function decodeName(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes).normalize('NFC');
  } catch {
    throw new ArchiveError('unsafe_path', 'A file name in the archive is not valid UTF-8');
  }
}

/** The unpacked bytes, or null as soon as they pass `limit`. */
async function inflate(data: Uint8Array, limit: number, path: string): Promise<Uint8Array | null> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    throw new ArchiveError('corrupt', `${path} could not be unpacked`);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export async function readZip(zip: Uint8Array, limits: ArchiveLimits): Promise<ArchiveFile[]> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = -1;
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 0xffff; i--) {
    if (view.getUint32(i, true) === EOCD) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new ArchiveError('not_a_zip', 'The file is not a zip archive');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) throw new ArchiveError('unsupported', 'Zip64 archives are not supported');
  if (count > limits.maxFiles * ENTRY_SLACK) throw new ArchiveError('too_large', 'The archive holds too many files');

  const files: ArchiveFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let entry = 0; entry < count; entry++) {
    if (at + 46 > zip.length || view.getUint32(at, true) !== CENTRAL) {
      throw new ArchiveError('corrupt', 'The archive is damaged');
    }
    const madeBy = view.getUint16(at + 4, true) >> 8;
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const skip = view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    const mode = view.getUint32(at + 38, true) >>> 16;
    const local = view.getUint32(at + 42, true);
    const raw = decodeName(zip.subarray(at + 46, at + 46 + nameLength)).replaceAll('\\', '/');
    at += 46 + nameLength + skip;

    if (raw.endsWith('/')) continue;
    const path = raw.startsWith('./') ? raw.slice(2) : raw;
    if (isArchiveNoise(path)) continue;
    try {
      validateTreePath(path, 'archive');
    } catch {
      throw new ArchiveError(
        'unsafe_path',
        `The archive holds an unsafe file name: ${JSON.stringify(path.slice(0, 80))}`,
      );
    }
    if (flags & 1) throw new ArchiveError('unsupported', 'Password-protected archives are not supported');
    if (method !== 0 && method !== 8) throw new ArchiveError('unsupported', `${path} uses an unsupported compression`);
    if (madeBy === 3 && (mode & S_IFMT) === S_IFLNK) {
      throw new ArchiveError('unsupported', `${path} is a link; only plain files are accepted`);
    }
    if (seen.has(path)) throw new ArchiveError('corrupt', `${path} appears twice in the archive`);
    seen.add(path);
    if (files.length >= limits.maxFiles) throw new ArchiveError('too_large', 'The archive holds too many files');
    if (local + 30 > zip.length || view.getUint32(local, true) !== LOCAL) {
      throw new ArchiveError('corrupt', 'The archive is damaged');
    }
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + packed > zip.length) throw new ArchiveError('corrupt', 'The archive is damaged');
    const data = zip.subarray(start, start + packed);
    let bytes: Uint8Array | null = null;
    if (method === 8) bytes = await inflate(data, limits.maxFileBytes, path);
    else if (data.length <= limits.maxFileBytes) bytes = data.slice();
    // An oversized file costs its whole limit, so a zip of them stops early too.
    total += bytes?.length ?? limits.maxFileBytes;
    if (total > limits.maxTotalBytes) throw new ArchiveError('too_large', 'The archive is too large once unpacked');
    files.push(bytes ? { path, bytes } : { path, bytes: new Uint8Array(0), oversize: true });
  }
  return files;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = (CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A zip of `files`, uncompressed, with UTF-8 names and a fixed date so equal input gives equal bytes. */
export function writeZip(files: readonly ArchiveFile[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const record = (size: number, fields: readonly [number, number, 2 | 4][]): Uint8Array => {
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    for (const [at, value, width] of fields) {
      if (width === 2) view.setUint16(at, value, true);
      else view.setUint32(at, value, true);
    }
    return out;
  };
  const DOS_DATE = 0x21; // 1980-01-01
  const UTF8_NAMES = 0x800;
  for (const file of files) {
    const name = encoder.encode(file.path);
    const crc = crc32(file.bytes);
    const size = file.bytes.length;
    const local = record(30, [
      [0, LOCAL, 4],
      [4, 20, 2],
      [6, UTF8_NAMES, 2],
      [12, DOS_DATE, 2],
      [14, crc, 4],
      [18, size, 4],
      [22, size, 4],
      [26, name.length, 2],
    ]);
    central.push(
      record(46, [
        [0, CENTRAL, 4],
        [4, 20, 2],
        [6, 20, 2],
        [8, UTF8_NAMES, 2],
        [14, DOS_DATE, 2],
        [16, crc, 4],
        [20, size, 4],
        [24, size, 4],
        [28, name.length, 2],
        [42, offset, 4],
      ]),
      name,
    );
    parts.push(local, name, file.bytes);
    offset += local.length + name.length + size;
  }
  const directory = central.reduce((n, part) => n + part.length, 0);
  const end = record(22, [
    [0, EOCD, 4],
    [8, files.length, 2],
    [10, files.length, 2],
    [12, directory, 4],
    [16, offset, 4],
  ]);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
