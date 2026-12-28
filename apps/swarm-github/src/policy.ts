import { holdsSecret, MICROS_PER_USD } from '@agentkit-mcp/swarm';
import { type FileChange, SYMLINK_MODE } from './patch.js';
import { DELIVERY_LIMITS, type DeliverRequest, Failure, type ReconcileRequest } from './protocol.js';

export const BRANCH_PREFIX = 'agentkit/';
const FILE_MODES = ['100644', '100755', SYMLINK_MODE];

/** The only branch a delivery may write. It follows from trusted ids, never from agent text. */
export function branchName({ runId, assignmentId }: ReconcileRequest): string {
  // Assignment ids allow characters that Git refuses in a branch name. No two ids share a branch.
  const safe = assignmentId.replace(/[^A-Za-z0-9_-]/g, (char) => `=${char.charCodeAt(0).toString(16)}`);
  return `${BRANCH_PREFIX}${runId}-${safe}`;
}

/** Hidden in the pull request and in the commit message, so a repeated delivery finds its own work. */
export function marker({ runId, assignmentId, patchSha256 }: ReconcileRequest): string {
  return `agentkit-delivery run=${runId} assignment=${assignmentId} patch=${patchSha256}`;
}

/**
 * Changes `[skip ci]` and `***NO_CI***`, because they switch the checks of a commit off. The stars become
 * fewer instead of none: without them `fix***es #5` would close an issue, and a title could end up empty.
 */
export function commitMessage(title: string, request: ReconcileRequest): string {
  return `${title
    .replaceAll('[', '(')
    .replaceAll(']', ')')
    .replace(/\*{3,}/g, '**')}\n\n${marker(request)}`;
}

/** Only the marker identifies a delivery: the title follows the issue, which people may rename. */
export function isCommitOf(message: string, request: ReconcileRequest): boolean {
  return message.endsWith(`\n\n${marker(request)}`);
}

export function checkChange({ path, old, new: next }: FileChange): void {
  const refuse = (problem: string) => new Failure('change_refused', `${quoted(path)}: ${problem}`);
  const names = path.toLowerCase().split('/');
  if (/[\p{C}\\]/u.test(path) || names.some((name) => ['', '.', '..', '.git', 'git~1'].includes(name))) {
    throw refuse('this path is not allowed');
  }
  if (names.at(-1) === '.gitmodules' || [old?.mode, next?.mode].includes('160000')) {
    throw refuse('submodules are not allowed');
  }
  const automation = names[0] === '.github' && [undefined, 'workflows', 'actions'].includes(names[1]);
  if (automation || names.at(-1) === 'codeowners') {
    throw refuse('workflows, actions and code owners are changed by people only');
  }
  // Of the old file too: a whole folder would otherwise pass as one deleted file.
  if ([old, next].some((side) => side && !FILE_MODES.includes(side.mode))) {
    throw refuse('this file type is not allowed');
  }
}

/**
 * A symbolic link may only lead to another place in the repository. After the name of a folder, `..` is
 * refused: the folder may itself be a link, and then it leads back from somewhere else.
 */
export function checkSymlink(path: string, destination: string | null): void {
  const inside: string[] = path.split('/').slice(0, -1);
  let allowed = destination !== null && destination !== '' && !/^\/|[\p{C}\\]/u.test(destination);
  let named = false;
  for (const name of destination?.split('/') ?? []) {
    if (name === '..') allowed &&= !named && inside.pop() !== undefined;
    else if (name !== '.' && name !== '') {
      named = true;
      inside.push(name.toLowerCase());
    }
  }
  if (!allowed || inside.includes('.git')) {
    throw new Failure('change_refused', `${quoted(path)}: the link may lead outside the repository`);
  }
}

/** Finds secrets by their well-known shape only. `place` is reported, never what was found. */
export function refuseSecrets(place: string, text: string): void {
  if (holdsSecret(text)) {
    throw new Failure('secret_found', `${place} seems to contain a secret, so nothing was published`);
  }
}

export function quoted(path: string): string {
  return JSON.stringify(path.length > 200 ? `${path.slice(0, 200)}…` : path);
}

/** The text of a pull request. Everything an agent wrote is untrusted and cleaned first. */
export function pullRequestText(request: DeliverRequest): { title: string; body: string } {
  const { target, summary, evidence, gaps, costMicros } = request;
  refuseSecrets('The pull request text', [request.title, summary, ...evidence, ...gaps].join('\n'));
  const list = (items: string[], none: string) => {
    const shown = items
      .slice(0, DELIVERY_LIMITS.listItems)
      .map((item) => `- ${clean(cut(showHtml(oneLine(item)), DELIVERY_LIMITS.itemChars))}`);
    const more = items.length - shown.length;
    return shown.length > 0 ? [...shown, ...(more > 0 ? [`- and ${more} more`] : [])].join('\n') : none;
  };
  const sections = [
    'AgentKit Swarm committed the patch, pushed the branch and opened this draft. Review the changes before merging.',
    ...(target.issue ? [`Closes #${target.issue}`] : []),
    '_The agent wrote its report before Swarm published this draft._',
    ...(evidence[0]?.startsWith('Verification: ')
      ? [
          'The verification below covers the opening patch. For later changes, see the latest commit and the matching test report on the run.',
        ]
      : []),
    // As a quote, unclosed Markdown in it cannot swallow the sections below.
    `## Summary\n\n${clean(cut(showHtml(summary), DELIVERY_LIMITS.summaryChars)).replace(/^/gm, '> ')}`,
    `## Evidence\n\n${list(evidence, 'No checks were reported.')}`,
    `## Gaps\n\n${list(gaps, 'None reported.')}`,
    `## Cost\n\n$${(costMicros / MICROS_PER_USD).toFixed(costMicros < MICROS_PER_USD ? 4 : 2)}`,
    `<!-- ${marker(request)} -->`,
  ];
  return { title: titleText(request.title), body: sections.join('\n\n') };
}

/** A title is plain text, where an escaped character would be shown as such. */
export function titleText(title: string): string {
  // Cleaning can make the text longer, and GitHub refuses a title that is too long.
  const cleaned = clean(cut(oneLine(title), DELIVERY_LIMITS.titleChars));
  return cut(cleaned, DELIVERY_LIMITS.titleChars).trim() || 'Changes';
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Shortens the text and drops invisible characters. */
function cut(text: string, limit: number): string {
  const visible = Array.from(text.replace(/\r\n?/g, '\n').replace(/[^\P{C}\n\t]/gu, ''));
  return visible.length > limit ? `${visible.slice(0, limit).join('')}…` : visible.join('');
}

/**
 * Shows HTML instead of applying it, so nothing in the text is hidden from the reviewer. Comes before
 * `cut`, because it makes the text longer and GitHub limits the whole.
 */
function showHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
}

/** What GitHub may act on after a closing keyword. A Markdown link can hide its destination anywhere. */
const REFERENCE = String.raw`(?:[a-z0-9][\w.-]*\/[\w.-]+)?#\d|GH-\d|https?:\/\/|www\.|\[`;
/** Not `\b`, because an underscore is Markdown for emphasis and not a part of the word. */
const CLOSING = new RegExp(
  `(?<![a-z0-9])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=(?:&amp;|&lt;|[^a-z0-9#])*(?:${REFERENCE}))`,
  'gi',
);

/** Removes what would notify people, close other issues or load images from elsewhere. */
function clean(text: string): string {
  return (
    text
      .replace(/!+\[/g, '[')
      // An address such as me@example.com stays.
      .replace(/(^|[^A-Za-z0-9])@+(?=[A-Za-z0-9])/g, '$1')
      .replace(CLOSING, 'about')
  );
}
