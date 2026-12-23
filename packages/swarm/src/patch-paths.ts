const HEADER = 'diff --git ';
const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

/** The files that a patch of `git diff --no-renames` changes, in its order. */
export function changedPaths(patch: Uint8Array): string[] {
  const paths = new Set<string>();
  for (const line of new TextDecoder().decode(patch).split('\n')) {
    // Every line of a file's content begins with another character.
    if (!line.startsWith(HEADER)) continue;
    // Without renames both names are the same, so each is half of the line, whatever characters it has.
    const names = line.slice(HEADER.length);
    const name = names.slice(0, (names.length - 1) / 2);
    paths.add((name.startsWith('"') ? unquoted(name.slice(1, -1)) : name).slice('a/'.length));
  }
  return [...paths];
}

/** Git writes a name with unusual characters as a C string, each byte of UTF-8 as three octal digits. */
function unquoted(name: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (const [, octal, escaped, plain] of name.matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gu)) {
    if (octal) bytes.push(Number.parseInt(octal, 8));
    else bytes.push(...encoder.encode(plain ?? ESCAPES[escaped ?? ''] ?? escaped));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
