import type { SwarmMessageView, SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { contentStateOf, fileStatus, isContentGone, titleOf } from './swarm.js';

/** Far above the list of a run; a larger file is left to the download. */
const MAX_BYTES = 1024 * 1024;
const MAX_SOURCES = 500;

export interface Source {
  id: string;
  title: string;
  /** Null unless it is a web address. */
  href: string | null;
  host: string;
  use: string;
}

const KINDS: Record<SwarmMessageView['kind'], string> = {
  finding: 'Finding',
  correction: 'Correction',
  decision: 'Decision',
  question: 'Question',
  reply: 'Reply',
};

/** What a message is, and for a decision whether a later one replaced it, when it was read or since. */
export function messageLabel(message: SwarmMessageView, all: readonly SwarmMessageView[]): string {
  const { kind, topic, version } = message;
  if (kind !== 'decision' || topic === null) return KINDS[kind];
  const replaced =
    message.replaced || all.some((other) => other.topic === topic && (other.version ?? 0) > (version ?? 0));
  return `${KINDS[kind]} on “${titleOf(topic)}”${replaced ? ' (replaced later)' : ''}`;
}

export const SOURCES_DELETED = 'The list of sources was deleted with the content of the run.';

/**
 * Which `sources.json` of an assignment can be read, and what is to be said about the lists that cannot. Both
 * are null while the files of a finished run are not known.
 */
export function sourcesOf(
  run: Pick<SwarmRunView, 'finished' | 'content'>,
  files: SwarmResultView['files'] | undefined,
  assignmentId: string,
  now: number,
): { artifactId: string | null; note: string | null } {
  const say = (note: string | null, artifactId: string | null = null) => ({ artifactId, note });
  if (isContentGone(run, now)) return say(SOURCES_DELETED);
  if (!run.finished) return say('Sources are listed once the run is over.');
  if (!files) return say(null);
  const lists = files.filter(
    (file) =>
      file.direction === 'output' &&
      file.assignmentId === assignmentId &&
      /(?:^|-)sources(?:-\d+)?\.json$/.test(file.name ?? ''),
  );
  const artifactId = lists.findLast((file) => file.state === 'ready')?.artifactId ?? null;
  const newest = lists.at(-1);
  if (!newest) {
    return say(
      ['working', 'collecting'].includes(contentStateOf(run, now))
        ? 'The files of this run are still being saved.'
        : 'This agent handed over no list of sources.',
    );
  }
  if (newest.state === 'ready') return say(null, artifactId);
  if (newest.state === 'pending') return say('A list of sources is still being saved.', artifactId);
  if (newest.state === 'deleted') return say('A list of sources was deleted.', artifactId);
  const { label, why } = fileStatus(newest);
  return say(`A list of sources is not available: ${label.toLowerCase()}. ${why ?? ''}`.trim(), artifactId);
}

/** An address that may become a link. An agent and the web wrote it, so only http and https do. */
function webAddress(text: string): URL | null {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** The sources in the bytes of a `sources.json`, or null when they are not such a list. */
export function sourcesIn(bytes: ArrayBuffer): Source[] | null {
  if (bytes.byteLength > MAX_BYTES) return null;
  let listed: unknown;
  try {
    listed = (JSON.parse(new TextDecoder().decode(bytes)) as { sources?: unknown } | null)?.sources;
  } catch {
    return null;
  }
  if (!Array.isArray(listed)) return null;
  return listed.slice(0, MAX_SOURCES).flatMap((entry: unknown, index) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { id, url, title, isRead, isCited } = entry as Record<string, unknown>;
    if (typeof url !== 'string') return [];
    const address = webAddress(url);
    const name = typeof title === 'string' && title.trim() ? title : url;
    return [
      {
        id: typeof id === 'string' ? id.slice(0, 16) : String(index + 1),
        title: titleOf(name),
        href: address?.href ?? null,
        host: address?.host ?? '',
        use: `${isRead === true ? 'page read' : 'search extract only'}${isCited === true ? ', cited' : ''}`,
      },
    ];
  });
}

/** What was read for the list of sources under `artifactId`. A newer list starts over. */
export interface SourcesRead<F> {
  artifactId: string;
  sources?: Source[] | null;
  failure?: F;
}

export function readFor<F>(read: SourcesRead<F> | null, artifactId: string | null): Partial<SourcesRead<F>> {
  return read !== null && read.artifactId === artifactId ? read : {};
}
