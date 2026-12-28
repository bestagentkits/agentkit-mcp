const HEADER = 'diff --git ';
const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

/** Only the locations on the original file. A point between lines denotes a pure insertion. */
export type Edit = [first: number, last: number];
export interface PatchFile {
  path: string;
  edits: Edit[];
}

/** The files that a patch of `git diff --no-renames` changes, in its order. */
export function changedPaths(patch: Uint8Array): string[] {
  return patchFiles(patch).map((file) => file.path);
}

/**
 * Git's unified diff includes unmodified context. Walk just the old line numbers and discard every
 * byte of the source text. Keep a bounded index even for very large or binary changes. When location
 * information is unavailable, including on legacy checkpoints, the shared-file warning still works.
 */
export function patchFiles(patch: Uint8Array): PatchFile[] {
  const files = new Map<string, PatchFile>();
  const text = new TextDecoder().decode(patch);
  let file: PatchFile | undefined,
    line = 0,
    first = 0,
    remaining = 2048;
  function flush() {
    if (file && first && remaining > 0) {
      file.edits.push(first === line ? [line - 0.5, line - 0.5] : [first, line - 1]);
      remaining--;
    }
    first = 0;
  }
  for (let pos = 0; pos < text.length; ) {
    const end = text.indexOf('\n', pos);
    const row = text.slice(pos, end < 0 ? text.length : end);
    pos = end < 0 ? text.length : end + 1;
    if (row.startsWith(HEADER)) {
      flush();
      line = 0;
      // With --no-renames both names are the same, even when they contain spaces.
      const names = row.slice(HEADER.length);
      const name = names.slice(0, (names.length - 1) / 2);
      const path = (name.startsWith('"') ? unquoted(name.slice(1, -1)) : name).slice('a/'.length);
      file = files.get(path) ?? { path, edits: [] };
      files.set(path, file);
    } else if (file && remaining > 0) {
      if (row.startsWith('@@')) {
        flush();
        const hunk = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+\d+(?:,\d+)? @@/.exec(row);
        line = hunk ? Number(hunk[1]) + Number(hunk[2] === '0') : 0;
      } else if (line && (row.startsWith('-') || row.startsWith('+'))) {
        first ||= line;
        if (row.startsWith('-')) line++;
      } else if (line && row.startsWith(' ')) {
        flush();
        line++;
      }
    }
  }
  flush();
  return [...files.values()];
}

/** Same old line or insertion point. This does not say whether Git can merge the changes. */
export function sharedEdit(a: readonly Edit[], b: readonly Edit[]): boolean {
  let j = 0;
  let edit = b[j];
  for (const [first, last] of a) {
    while (edit && edit[1] < first) edit = b[++j];
    if (edit && edit[0] <= last) return true;
  }
  return false;
}

/** Git writes a name with unusual characters as a C string, each byte of UTF-8 as three octal digits. */
function unquoted(name: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (const [, octal, escaped, plain] of name.matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gu)) {
    if (octal) bytes.push(Number.parseInt(octal, 8));
    else for (const byte of encoder.encode(plain ?? ESCAPES[escaped ?? ''] ?? escaped)) bytes.push(byte);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
