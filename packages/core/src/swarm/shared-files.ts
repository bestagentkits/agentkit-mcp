import { QUOTED_ISSUE } from './team.js';

/**
 * Files that the quoted text of an issue names, so a plan can warn about issues that may get in each
 * other's way. The text is other people's: only plain path characters are taken, and only a few.
 */

const PATHS_PER_ISSUE = 20;
const PATH_CHARS = 120;
const WARNINGS = 5;
/** Runs of path characters. One class without repetition around it, so no text makes it slow. */
const WORD = /[\w./[\]-]+/g;
/** One folder or file name, also a hidden one, or a route parameter such as `[slug]`. */
const SEGMENT = /^(?:\.?[\w-][\w.-]*|\[\[?[\w.-]+\]?\][\w.-]*)$/;
const EXTENSION =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonc|md|mdx|py|go|rs|java|kt|rb|php|c|h|cpp|cs|swift|css|scss|html|yml|yaml|toml|sql|sh|vue|svelte)$/;
/** Names of software that only look like a file. */
const NOT_A_FILE = /^(?:(?:node|next|nuxt|vue|react|express|d3|three|chart)\.js|\.d\.ts)$/i;

/** The path-like words of the issue quoted in these instructions, each once, in the order found. */
export function quotedPaths(instructions: string): string[] {
  const at = instructions.lastIndexOf(QUOTED_ISSUE);
  if (at < 0) return [];
  const quoted = instructions
    .slice(at + QUOTED_ISSUE.length)
    .split('\n')
    .filter((line) => line.startsWith('> '))
    .map((line) => line.slice(2).replace(/\bhttps?:\/\/\S+/g, ' '))
    .join('\n');
  const found = new Set<string>();
  for (const [word] of quoted.matchAll(WORD)) {
    const path = pathIn(word);
    if (!path) continue;
    found.add(path);
    if (found.size === PATHS_PER_ISSUE) break;
  }
  return [...found];
}

/** The repository path this word names, without how it was reached from somewhere; null when it names none. */
function pathIn(word: string): string | null {
  if (word.length > PATH_CHARS) return null;
  // The brackets and the full stop of the sentence around it are not part of the name.
  let path = word.replace(/[.\]]+$/, '').replace(/^(?:\.{0,2}\/)+/, '');
  const [first = ''] = path.split('/', 1);
  if (first.startsWith('[') && !first.includes(']')) path = path.slice(1);
  if (!EXTENSION.test(path) || NOT_A_FILE.test(path)) return null;
  return path.split('/').every((segment) => SEGMENT.test(segment)) ? path : null;
}

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
/** The name of the source a test file is for; null for a file that is no test. */
function testedName(path: string): string | null {
  const name = baseOf(path);
  const found = /^(.+?)(?:\.(?:test|spec)|_test)(\.\w+)$/.exec(name) ?? /^test_(.+)(\.py)$/.exec(name);
  return found ? `${found[1]}${found[2]}` : null;
}

/** What makes two named files likely to be changed together; null when nothing does. */
function meet(a: string, b: string): string | null {
  // A name without a folder can mean that file in any folder.
  if (a === b || (!a.includes('/') && a === baseOf(b)) || (!b.includes('/') && b === baseOf(a))) {
    return `both name ${a.includes('/') ? a : b}`;
  }
  if (testedName(a) === baseOf(b)) return `name ${b} and its test ${a}`;
  if (testedName(b) === baseOf(a)) return `name ${a} and its test ${b}`;
  return null;
}

interface Planned {
  id: string;
  issue: number | null;
  after: readonly string[];
  instructions?: string;
}

/** A warning for each two issues that name the same file and do not wait for each other. It changes nothing. */
export function sharedFileWarnings(tasks: readonly Planned[]): string[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const needs = (id: string, other: string): boolean =>
    byId.get(id)?.after.some((before) => before === other || needs(before, other)) === true;
  const issues = tasks.flatMap((task) => {
    const paths = task.issue === null ? [] : quotedPaths(task.instructions ?? '');
    return paths.length > 0 ? [{ ...task, paths }] : [];
  });
  const warnings: string[] = [];
  for (const [index, second] of issues.entries()) {
    for (const first of issues.slice(0, index)) {
      if (warnings.length === WARNINGS) return warnings;
      if (needs(first.id, second.id) || needs(second.id, first.id)) continue;
      const why = first.paths.flatMap((a) => second.paths.flatMap((b) => meet(a, b) ?? []))[0];
      if (!why) continue;
      warnings.push(
        `Warning: #${first.issue} and #${second.issue} ${why}. Their drafts may conflict; to run one after the other, add ${first.issue} to \`after\` of #${second.issue}.`,
      );
    }
  }
  return warnings;
}
