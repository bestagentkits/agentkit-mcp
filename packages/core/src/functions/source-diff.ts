/**
 * A line diff of two function sources for review (ADR 0043): the longest common subsequence of
 * lines, written as `+`, `-` and unchanged lines, with unchanged runs away from a change collapsed.
 * Bounded: when the two sources together would need more than {@link MAX_DIFF_CELLS} comparisons,
 * only the counts of differing lines are answered.
 */

export const MAX_DIFF_CELLS = 4_000_000;
/** Unchanged lines kept on each side of a change. */
const CONTEXT = 3;
/** Most lines one diff answers. */
const MAX_LINES = 400;

export interface SourceDiff {
  added: number;
  removed: number;
  /** `+ line`, `- line`, `  line`, and `@@` where unchanged lines were left out; absent when too large. */
  lines?: string[];
  truncated: boolean;
}

export function diffSources(before: string, after: string): SourceDiff {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length * b.length > MAX_DIFF_CELLS) {
    const left = new Set(a);
    const right = new Set(b);
    return {
      added: b.filter((line) => !left.has(line)).length,
      removed: a.filter((line) => !right.has(line)).length,
      truncated: true,
    };
  }
  // lcs[i][j]: common lines of a[i..] and b[j..], in one flat array.
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * width + j] ?? 0, lcs[i * width + j + 1] ?? 0);
    }
  }
  const ops: { op: ' ' | '+' | '-'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ op: ' ', text: a[i] as string });
      i += 1;
      j += 1;
    } else if (i < a.length && (j >= b.length || (lcs[(i + 1) * width + j] ?? 0) >= (lcs[i * width + j + 1] ?? 0))) {
      // Removals first, as unified diffs show them.
      ops.push({ op: '-', text: a[i] as string });
      i += 1;
    } else {
      ops.push({ op: '+', text: b[j] as string });
      j += 1;
    }
  }
  const changed = ops.map((entry) => entry.op !== ' ');
  const near = (index: number) =>
    changed.slice(Math.max(0, index - CONTEXT), Math.min(ops.length, index + CONTEXT + 1)).some(Boolean);
  const lines: string[] = [];
  let skipped = false;
  for (const [index, entry] of ops.entries()) {
    if (entry.op === ' ' && !near(index)) {
      if (!skipped) lines.push('@@');
      skipped = true;
      continue;
    }
    skipped = false;
    lines.push(`${entry.op} ${entry.text}`);
  }
  return {
    added: ops.filter((entry) => entry.op === '+').length,
    removed: ops.filter((entry) => entry.op === '-').length,
    lines: lines.slice(0, MAX_LINES),
    truncated: lines.length > MAX_LINES,
  };
}
