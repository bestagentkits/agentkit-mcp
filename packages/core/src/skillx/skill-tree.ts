/**
 * The `agentkit.skill-tree/v1` rules a SkillX manifest's `files` list must pass: path and segment
 * rules, noise exclusion, NFC, case collisions, limits, and the line serialization whose SHA-256 is
 * the tree digest (`releaseDigest`).
 *
 * Unicode classification (`\p{Cf}`, `\p{Cn}`) and case folding use the JavaScript engine's Unicode
 * tables, which can be newer than the contract's pinned Unicode 15.0. Case folding is approximated
 * as NFD(lower(upper(NFD(path)))), which agrees with full case folding (CaseFolding.txt C+F) on the
 * cases that matter for collisions, including "ß"/"ss", the Kelvin sign and final sigma.
 */
import { verifyFail } from './errors.js';

export const TREE_SCHEMA = 'agentkit.skill-tree/v1';
export const MODE_REGULAR = '100644';
export const MODE_EXECUTABLE = '100755';

/** Contract limits; exact, not tunables. */
export const TREE_LIMITS = { maxFiles: 4096, maxFileSize: 32 * 1024 * 1024, maxTreeSize: 256 * 1024 * 1024 } as const;

export interface TreeFile {
  path: string;
  mode: string;
  sha256: string;
  size: number;
}

const encoder = new TextEncoder();
const byteLength = (s: string) => encoder.encode(s).length;

const NOISE_DIRS = new Set(['.git', '.hg', '.svn', '__pycache__', '.pytest_cache']);
const NOISE_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const WINDOWS_RESERVED = new Set([
  ...['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$'],
  ...['COM', 'LPT'].flatMap((p) => [...'0123456789', '¹', '²', '³'].map((d) => p + d)),
]);
const TEMP_PREFIX = '.ak-tmp.';
const FORBIDDEN_CHAR = /[\\:<>"|?*\p{Cc}\p{Cf}\p{Cn}\p{Cs}]/u;
const LONE_SURROGATE = /\p{Cs}/u;

function asciiUpper(s: string): string {
  return s.replace(/[a-z]/g, (c) => c.toUpperCase());
}

/** Whether Windows resolves a segment to a device ("CON", "con .txt", "LPT¹.md"). */
export function isWindowsReservedName(segment: string): boolean {
  const stem = segment.split('.', 1)[0] ?? '';
  return WINDOWS_RESERVED.has(asciiUpper(stem.replace(/ +$/, '')));
}

function isShortNameShaped(segment: string): boolean {
  const stem = segment.split('.', 1)[0] ?? '';
  return byteLength(stem) <= 8 && /~[0-9]/.test(stem);
}

const PATH_RULES: [string, (p: string) => boolean][] = [
  ['is empty', (p) => p === ''],
  ['is not valid UTF-8', (p) => LONE_SURROGATE.test(p)],
  ['exceeds 512 bytes', (p) => byteLength(p) > 512],
  ['exceeds 32 segments', (p) => p.split('/').length > 32],
];

const SEGMENT_RULES: [string, (s: string) => boolean][] = [
  ['is empty (absolute path or repeated separator)', (s) => s === ''],
  ['is a relative directory reference', (s) => s === '.' || s === '..'],
  ['exceeds 255 bytes', (s) => byteLength(s) > 255],
  [`starts with the reserved temporary-file prefix ${TEMP_PREFIX}`, (s) => s.startsWith(TEMP_PREFIX)],
  ['contains a forbidden, control, format or unassigned character', (s) => FORBIDDEN_CHAR.test(s)],
  ['ends with a space or dot', (s) => s.endsWith(' ') || s.endsWith('.')],
  ['is a Windows reserved device name', isWindowsReservedName],
  ['is shaped like an 8.3 short name', isShortNameShaped],
];

/** The reason a segment fails the segment rules, or undefined. Identity segments reuse it. */
export function segmentViolation(segment: string): string | undefined {
  return SEGMENT_RULES.find(([, bad]) => bad(segment))?.[0];
}

/** Check one tree path: `tree.unsafe_path` for structural faults, then `tree.non_nfc_path`. */
export function validateTreePath(path: string, field: string): void {
  const rule = PATH_RULES.find(([, bad]) => bad(path));
  if (rule) throw verifyFail('tree.unsafe_path', field, `path ${rule[0]}`);
  for (const segment of path.split('/')) {
    const reason = segmentViolation(segment);
    if (reason) throw verifyFail('tree.unsafe_path', field, `segment ${JSON.stringify(segment)} ${reason}`);
  }
  if (path.normalize('NFC') !== path) throw verifyFail('tree.non_nfc_path', field, 'path is not in Unicode NFC');
}

/** Excluded noise: a VCS/cache directory segment or an OS metadata file name. */
export function isNoisePath(path: string): boolean {
  const segments = path.split('/');
  const name = segments.pop() ?? '';
  return segments.some((d) => NOISE_DIRS.has(d)) || NOISE_FILES.has(name);
}

/** Order two strings by their UTF-8 bytes (equivalently, by code points). */
export function compareUtf8(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return x.length - y.length;
}

function foldKey(p: string): string {
  return p.normalize('NFD').toUpperCase().toLowerCase().normalize('NFD');
}

function dirPrefixes(p: string): string[] {
  const out: string[] = [];
  for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) out.push(p.slice(0, i));
  return out;
}

/**
 * Whole-list tree checks in contract order: limits, non-empty, no file that is also a directory
 * (`tree.unsafe_path`), then case collisions. Per-path rules run earlier, per entry.
 */
export function checkTree(files: readonly TreeFile[]): void {
  let total = 0;
  for (const [i, f] of files.entries()) {
    if (i + 1 > TREE_LIMITS.maxFiles) throw verifyFail('tree.limit_exceeded', 'files', 'too many files');
    if (f.size > TREE_LIMITS.maxFileSize) throw verifyFail('tree.limit_exceeded', `files[${i}]`, 'file too large');
    total += f.size;
    if (total > TREE_LIMITS.maxTreeSize) throw verifyFail('tree.limit_exceeded', 'files', 'tree too large');
  }
  if (files.length === 0) throw verifyFail('tree.empty', 'files', 'tree contains no files');
  const dirOwner = new Map<string, string>();
  for (const f of files) for (const d of dirPrefixes(f.path)) if (!dirOwner.has(d)) dirOwner.set(d, f.path);
  for (const f of files) {
    if (dirOwner.has(f.path)) throw verifyFail('tree.unsafe_path', 'files', `${f.path} is a file and a directory`);
  }
  const byKey = new Set<string>();
  for (const f of files) {
    const key = foldKey(f.path);
    if (byKey.has(key)) throw verifyFail('tree.case_collision', 'files', `${f.path} collides under case folding`);
    byKey.add(key);
  }
  const foldedDirs = new Map<string, string>();
  let dirConflict = false;
  for (const d of dirOwner.keys()) {
    const prior = foldedDirs.get(foldKey(d));
    if (prior === undefined) foldedDirs.set(foldKey(d), d);
    else if (prior !== d) dirConflict = true;
  }
  for (const f of files) {
    if (foldedDirs.has(foldKey(f.path))) {
      throw verifyFail('tree.case_collision', 'files', `${f.path} collides with a directory under case folding`);
    }
  }
  if (dirConflict) throw verifyFail('tree.case_collision', 'files', 'two directories collide under case folding');
}

/** The `agentkit.skill-tree/v1` serialization of files in UTF-8 byte order. */
export function serializeTree(files: readonly TreeFile[]): string {
  const sorted = [...files].sort((a, b) => compareUtf8(a.path, b.path));
  return `${TREE_SCHEMA}\n${sorted.map((f) => `${f.mode} ${f.sha256} ${f.size} ${f.path}\n`).join('')}`;
}

export async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === 'string' ? encoder.encode(bytes) : bytes;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** `sha256:` plus the hex SHA-256 of the tree serialization. */
export async function treeDigest(files: readonly TreeFile[]): Promise<string> {
  return `sha256:${await sha256Hex(serializeTree(files))}`;
}
