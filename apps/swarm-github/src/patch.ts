import { type ByteString, concat, decodeUtf8, fromByteString, readAtMost, toByteString } from './bytes.js';
import { DELIVERY_LIMITS, Failure } from './protocol.js';

export const SYMLINK_MODE = '120000';

/** One side of a change. `sha` is null when only the mode changes, because the patch then has no id. */
export interface FileVersion {
  mode: string;
  sha: string | null;
}

export interface FileChange {
  path: string;
  old: FileVersion | null;
  new: FileVersion | null;
  /** The new content builds on the old one; otherwise on an empty file. */
  usesOld: boolean;
  /** What leads to the new content. */
  content: Content;
  /** What the patch shows as removed together with the old file. */
  deletion?: Content;
}

type Content = { hunks: Hunk[] } | { binary: BinaryPatch };

interface Hunk {
  /** Index of the first replaced line. */
  start: number;
  removed: number;
  /** The context and the removed lines, which the old content must have at this place. */
  before: ByteString;
  /** The context and the added lines. */
  after: ByteString;
  /** Only the added lines, for the search for secrets. */
  added: ByteString;
}

interface BinaryPatch {
  method: 'literal' | 'delta';
  size: number;
  compressed: Uint8Array<ArrayBuffer>;
}

/**
 * Reads the patch the sandbox writes: `git diff --binary --full-index --no-renames`. A container that
 * ran agent code made it, so anything that Git would not write is refused: a reviewer must see
 * exactly what gets published.
 */
export function parsePatch(patch: Uint8Array): FileChange[] {
  const lines = toByteString(patch).split('\n');
  if (lines.pop() !== '') throw invalid();
  const changes = new Map<string, FileChange>();
  let at = 0;
  while (at < lines.length) {
    const path = headerPath(lines[at++] ?? '');
    let before: string | undefined;
    let after: string | undefined;
    let created = false;
    let deleted = false;
    let ids: RegExpExecArray | null = null;
    for (; at < lines.length; at++) {
      const line = lines[at] ?? '';
      const mode = /^(old|new|new file|deleted file) mode (\d{6})$/.exec(line);
      const index = /^index ([0-9a-f]{40})\.\.([0-9a-f]{40})(?: (\d{6}))?$/.exec(line);
      if (mode) {
        if (ids || (mode[1]?.startsWith('new') ? after : before)) throw invalid();
        if (mode[1] !== 'new' && mode[1] !== 'new file') before = mode[2];
        else after = mode[2];
        created ||= mode[1] === 'new file';
        deleted ||= mode[1] === 'deleted file';
      } else if (index) {
        // Git repeats the mode here only when no other line names one.
        if (ids || (index[3] && (before || after))) throw invalid();
        ids = index;
        if (index[3]) before = after = index[3];
      } else break;
    }
    if (created === Boolean(before) || deleted === Boolean(after)) throw invalid();
    // Git writes a file that turns into a symbolic link as a deletion and a creation.
    if (before && after && (before === SYMLINK_MODE) !== (after === SYMLINK_MODE)) throw invalid();
    // Only a change of nothing but the mode has no ids.
    if (!ids && (created || deleted || /^(---|GIT) /.test(lines[at] ?? ''))) throw invalid();
    let content: Content = { hunks: [] };
    if (lines[at]?.startsWith('--- ')) {
      if (label(lines[at++], '--- ') !== (created ? '/dev/null' : `a/${path}`)) throw invalid();
      if (label(lines[at++], '+++ ') !== (deleted ? '/dev/null' : `b/${path}`)) throw invalid();
      while (lines[at]?.startsWith('@@ ')) at = readHunk(lines, at, content.hunks);
    } else if (lines[at] === 'GIT binary patch') {
      const read = readBinary(lines, at + 1);
      content = { binary: read.binary };
      at = read.at;
    }
    const change: FileChange = {
      path,
      old: before ? { mode: before, sha: ids?.[1] ?? null } : null,
      new: after ? { mode: after, sha: ids?.[2] ?? null } : null,
      usesOld: !created && !deleted,
      content: deleted ? { hunks: [] } : content,
      ...(deleted && { deletion: content }),
    };
    const earlier = changes.get(path);
    if (earlier && (earlier.new || change.old)) throw invalid();
    changes.set(path, earlier ? { ...earlier, ...change, old: earlier.old } : change);
    if (changes.size > DELIVERY_LIMITS.files) {
      throw new Failure('change_refused', `The change has more than ${DELIVERY_LIMITS.files} files`);
    }
  }
  if (changes.size === 0) throw new Failure('change_refused', 'The change is empty');
  return [...changes.values()];
}

/**
 * What `content` turns `old` into. The caller compares its object id. That id is part of the patch, so
 * it proves nothing about lines the patch calls unchanged: those are compared with `old` here.
 */
export async function applyChange(content: Content, old: Uint8Array): Promise<Uint8Array> {
  if ('binary' in content) {
    const { method, size, compressed } = content.binary;
    const data = await inflate(compressed, size);
    return method === 'literal' ? data : applyDelta(old, data);
  }
  const { hunks } = content;
  if (hunks.length === 0) return old;
  const text = toByteString(old);
  const starts = [0];
  for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', end + 1)) starts.push(end + 1);
  const offset = (line: number) => starts[line] ?? text.length;
  const result: string[] = [];
  let line = 0;
  for (const hunk of hunks) {
    if (hunk.start < line) throw invalid();
    append(result, text.slice(offset(line), offset(hunk.start)));
    append(result, hunk.after);
    line = hunk.start + hunk.removed;
    if (text.slice(offset(hunk.start), offset(line)) !== hunk.before) throw invalid();
  }
  append(result, text.slice(offset(line)));
  return fromByteString(result.join(''));
}

/** Binary content that is there as a whole needs no old file, which may be too large to read. */
export function buildsOnOld(content: Content | undefined): boolean {
  return content !== undefined && !('binary' in content && content.binary.method === 'literal');
}

/** Only the end of a file may lack a newline. Elsewhere two lines of the patch would become one. */
function append(parts: string[], text: string): void {
  if (text === '') return;
  if (parts.at(-1)?.endsWith('\n') === false) throw invalid();
  parts.push(text);
}

export function invalid(): Failure {
  return new Failure('patch_invalid');
}

/** Both names are the same without renames, which makes a header with spaces unambiguous. */
function headerPath(line: string): string {
  const names = /^diff --git (.+)$/s.exec(line)?.[1] ?? '';
  const middle = (names.length - 1) / 2;
  const [a, b] = [names.slice(0, middle), names.slice(middle + 1)].map(unquote);
  if (!a?.startsWith('a/') || !b?.startsWith('b/') || a.slice(2) !== b.slice(2)) throw invalid();
  const path = decodeUtf8(fromByteString(a.slice(2)));
  if (path === null) throw new Failure('change_refused', 'A file name is not valid UTF-8');
  return path;
}

/** The name in a `---` or `+++` line. Git ends it with a tab when it has a space. */
function label(line: string | undefined, prefix: string): string | null {
  if (!line?.startsWith(prefix)) throw invalid();
  return decodeUtf8(fromByteString(unquote(line.slice(prefix.length).replace(/\t$/, ''))));
}

const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

function unquote(name: ByteString): ByteString {
  if (!name.startsWith('"')) return name;
  return name.slice(1, -1).replace(/\\([0-3][0-7]{2}|.)/gs, (_, code: string) => {
    return code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8)) : (ESCAPES[code] ?? code);
  });
}

function readHunk(lines: string[], at: number, hunks: Hunk[]): number {
  const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[at++] ?? '');
  if (!header) throw invalid();
  const removed = Number(header[2] ?? 1);
  let oldLeft = removed;
  let newLeft = Number(header[3] ?? 1);
  const before: string[] = [];
  const after: string[] = [];
  const added: string[] = [];
  while (oldLeft > 0 || newLeft > 0) {
    const line = lines[at++];
    // With `diff.suppressBlankEmpty` Git leaves out the space before an empty line.
    const kind = line === '' ? ' ' : line?.[0];
    if (line === undefined || (kind !== ' ' && kind !== '+' && kind !== '-')) throw invalid();
    if (kind !== '+') oldLeft--;
    if (kind !== '-') newLeft--;
    // "\ No newline at end of file" belongs to the line above it.
    const last = lines[at]?.startsWith('\\') === true;
    if (last) at++;
    const content = line.slice(1) + (last ? '' : '\n');
    if (kind !== '+') append(before, content);
    if (kind !== '-') append(after, content);
    if (kind === '+') added.push(content);
  }
  if (oldLeft < 0 || newLeft < 0) throw invalid();
  // A hunk that removes nothing names the line before it.
  const start = Number(header[1]) - (removed === 0 ? 0 : 1);
  hunks.push({ start, removed, before: before.join(''), after: after.join(''), added: added.join('') });
  return at;
}

/** The first block leads to the new content. The second one leads back and is not used. */
function readBinary(lines: string[], at: number): { binary: BinaryPatch; at: number } {
  const block = (): BinaryPatch | null => {
    const header = /^(literal|delta) (\d+)$/.exec(lines[at] ?? '');
    if (!header) return null;
    at++;
    const data: Uint8Array[] = [];
    for (let line = lines[at++]; line; line = lines[at++]) data.push(decodeBase85(line));
    return { method: header[1] === 'delta' ? 'delta' : 'literal', size: Number(header[2]), compressed: concat(data) };
  };
  const binary = block();
  if (!binary) throw invalid();
  if (binary.size > DELIVERY_LIMITS.contentBytes) throw tooLarge();
  block();
  return { binary, at };
}

export function tooLarge(): Failure {
  return new Failure('change_refused', `The changed files have more than ${DELIVERY_LIMITS.contentBytes} bytes`);
}

const BASE85 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~';

/** The first character is the number of bytes in the line, then five characters hold four bytes. */
function decodeBase85(line: string): Uint8Array {
  const code = line.charCodeAt(0);
  const size = code >= 97 ? code - 97 + 27 : code - 65 + 1;
  if (!(size >= 1 && size <= 52) || line.length !== 1 + Math.ceil(size / 4) * 5) throw invalid();
  const bytes = new Uint8Array(Math.ceil(size / 4) * 4);
  for (let at = 1; at < line.length; at += 5) {
    let value = 0;
    for (const char of line.slice(at, at + 5)) {
      const digit = BASE85.indexOf(char);
      if (digit < 0) throw invalid();
      value = value * 85 + digit;
    }
    if (value > 0xffffffff) throw invalid();
    new DataView(bytes.buffer).setUint32(((at - 1) / 5) * 4, value);
  }
  return bytes.subarray(0, size);
}

async function inflate(compressed: Uint8Array<ArrayBuffer>, size: number): Promise<Uint8Array> {
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate'));
  const data = await readAtMost(stream, size).catch(() => null);
  if (data?.byteLength !== size) throw invalid();
  return data;
}

/** Git's delta format: two sizes, then instructions that copy from the old content or insert bytes. */
function applyDelta(old: Uint8Array, delta: Uint8Array): Uint8Array {
  let at = 0;
  const next = () => {
    const byte = delta[at++];
    if (byte === undefined) throw invalid();
    return byte;
  };
  const size = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = next();
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
  };
  if (size() !== old.byteLength) throw invalid();
  const length = size();
  if (length > DELIVERY_LIMITS.contentBytes) throw tooLarge();
  const result = new Uint8Array(length);
  let end = 0;
  while (at < delta.byteLength) {
    const command = next();
    let part: Uint8Array;
    if (command & 0x80) {
      let from = 0;
      let count = 0;
      for (let i = 0; i < 4; i++) if (command & (1 << i)) from += next() * 2 ** (8 * i);
      for (let i = 0; i < 3; i++) if (command & (0x10 << i)) count += next() * 2 ** (8 * i);
      part = old.subarray(from, from + (count || 0x10000));
    } else {
      part = delta.subarray(at, at + command);
      at += command;
    }
    if (command === 0 || end + part.byteLength > length) throw invalid();
    result.set(part, end);
    end += part.byteLength;
  }
  if (end !== length) throw invalid();
  return result;
}
