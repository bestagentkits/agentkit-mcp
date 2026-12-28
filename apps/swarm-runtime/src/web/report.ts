import { normalizedUrl, type Register, type Source } from './sources.js';

/**
 * The result files of a research run. What a model wrote is checked against the register of the run: a
 * cited id that no tool returned, or an address that none returned, is taken out and its line is marked
 * as unsupported. That a cited page really says what a line claims is not checked.
 */
export interface ResearchText {
  summary: string;
  contradictions: readonly string[];
  gaps: readonly string[];
}

/** A bracket that starts like a source id, with whatever else a model puts into it. */
const CITATION = /[[【]\s*(?:(?:see|sources?|from|per)\b:?\s*)?\^?S\d{1,6}\b[^[\]【】\n]{0,80}[\]】]/gi;
const CITED_ID = /\bS\d{1,6}\b/gi;
/** Up to what cannot be part of an address, the next citation or the target of a markdown link. */
const ADDRESS = /\bhttps?:\/\/(?:(?!\]\(|[[【]\^?S\d)[^\s<>"`“”‘’（）【】。，、；：！？…])+/gi;
export const NOT_A_SOURCE = '(address removed: no tool of this run returned it)';

export interface Checked {
  text: string;
  cited: Set<string>;
  /** Lines that cite or name something this run never saw. */
  unsupported: number;
  /** Lines of prose without any citation. */
  uncited: number;
}

/** An address without the punctuation of the sentence around it. A bracket that it opened itself stays. */
function addressIn(found: string): string {
  const count = (text: string, mark: string) => text.split(mark).length - 1;
  let url = found;
  const isExtra = (close: string, open: string) => url.endsWith(close) && count(url, close) > count(url, open);
  while (/[.,;:!?*_|']$/.test(url) || isExtra(')', '(') || isExtra(']', '[')) url = url.slice(0, -1);
  return url;
}

/** `named` are addresses that a line may mention although nothing was read there. They support nothing. */
export function checkCitations(text: string, sources: readonly Source[], named: readonly string[] = []): Checked {
  const ids = new Set(sources.map(({ id }) => id));
  const urls = new Set([...sources.map(({ url }) => url), ...named]);
  const cited = new Set<string>();
  let unsupported = 0;
  let uncited = 0;
  const lines = text.split('\n').map((line) => {
    const invented: string[] = [];
    let isRemoved = false;
    let cites = false;
    const withoutAddresses = line.replace(ADDRESS, (found) => {
      const address = addressIn(found);
      // A possessive or a footnote mark may follow a listed address without a space.
      const listedAddress = [address, address.replace(/(?:'s|\[\^?\d{1,3}\])+$/i, '')].some((one) => {
        const url = normalizedUrl(one);
        return url !== null && urls.has(url);
      });
      if (listedAddress) return found;
      isRemoved = true;
      return `${NOT_A_SOURCE}${found.slice(address.length)}`;
    });
    const next = withoutAddresses.replace(CITATION, (found) => {
      const given = (found.match(CITED_ID) ?? []).map((id) => id.toUpperCase());
      const real = given.filter((id) => ids.has(id));
      for (const id of real) cited.add(id);
      invented.push(...given.filter((id) => !ids.has(id)));
      if (real.length === 0) return '';
      cites = true;
      return real.length === given.length ? found : `[${real.join(', ')}]`;
    });
    if (invented.length || isRemoved) {
      unsupported += 1;
      const why = invented.length
        ? `it cites ${[...new Set(invented)].join(', ')}, which is no source of this run`
        : 'it names an address that no tool returned';
      return `${next.trimEnd()} **[unsupported: ${why}]**`;
    }
    const isProse = line.trim().length > 40 && !/^\s*(#|\||```)/.test(line) && !/:\s*$/.test(line);
    if (isProse && !cites) uncited += 1;
    return next;
  });
  return { text: lines.join('\n'), cited, unsupported, uncited };
}

/** What the runtime itself knows the result is missing. */
function runtimeNotes(register: Register, searchable: boolean): string[] {
  return [
    ...(searchable ? [] : ['Web search and reading web pages are not configured on this gateway.']),
    ...register.problems.map((problem) => `A web search failed or was not possible: ${problem}.`),
    ...(register.failed.length ? [`Sources that could not be read: ${register.failed.length}.`] : []),
  ];
}

const listed = (lines: readonly string[], none: string) =>
  lines.length ? lines.map((line) => `- ${line}`).join('\n') : none;

/** A prefix must not turn a real URL into a different address, split a citation or leave half a character. */
export function excerptOf(text: string, limit: number, suffix = ' [cut]'): string {
  if (text.length <= limit) return text;
  if (limit <= suffix.length) return suffix.slice(0, Math.max(0, limit));
  let end = limit - suffix.length;
  // An address can overlap a citation. Moving left past one can put the cut inside the other.
  const spans = [];
  for (const pattern of [CITATION, ADDRESS]) {
    for (const match of text.matchAll(pattern)) {
      if (match.index >= end) break;
      spans.push({ start: match.index, stop: match.index + match[0].length });
    }
  }
  for (const { start, stop } of spans.sort((a, b) => b.start - a.start)) {
    if (start < end && stop > end) end = start;
  }
  if (end > 0 && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(0, end).trimEnd() + suffix;
}

// Even a closing review of 50 results sees the first 1,200 characters of each summary.
// Leave room for both kinds of uncertainty and the start of the findings in that space.
const CAVEAT_CHARS = 440;
function caveat(label: string, items: readonly Checked[]): string {
  if (items.length === 0) return '';
  const warning = items.some(({ unsupported }) => unsupported > 0) ? ' [unsupported claims]' : '';
  const text = items.map(({ text }) => text).join(' · ');
  return `${label}${warning}: ${excerptOf(text, CAVEAT_CHARS)}`;
}

export function researchResult(
  { summary, contradictions, gaps }: ResearchText,
  register: Register,
  searchable: boolean,
): { summary: string; caveats: string; note: string; report: string; sources: string } {
  const { sources } = register;
  const findings = checkCitations(summary, sources);
  // Saying which page could not be read is honest, so those addresses stay where something is missing.
  const unread = register.failed.map(({ url }) => url);
  const check = (text: string) => checkCitations(text, sources, unread);
  const contra = contradictions.map(check);
  const missing = gaps.map(check);
  const all = [findings, ...contra, ...missing];
  const unsupported = all.reduce((sum, one) => sum + one.unsupported, 0);
  const cited = new Set(all.flatMap((one) => [...one.cited]));
  const notes = [
    ...runtimeNotes(register, searchable),
    ...(unsupported ? [`Statements marked unsupported: ${unsupported}.`] : []),
  ];
  const describe = ({ id, url, title, foundAt, isRead }: Source) =>
    `${id}: ${title.replace(/[\r\n[\]<>]+/g, ' ') || 'Untitled'} <${url}> (${isRead ? 'page read' : 'search extract only'}, ${foundAt})`;
  const report = [
    '# Research report',
    '## Findings',
    findings.text.trim() || 'The agent gave no findings.',
    '## Contradictions',
    listed(
      contra.map((one) => one.text),
      'The agent reported none. That is not proof that the sources agree.',
    ),
    '## Missing evidence',
    listed(
      [
        ...missing.map((one) => one.text),
        ...runtimeNotes(register, searchable),
        ...(findings.uncited ? [`Statements in the findings that cite no source: ${findings.uncited}.`] : []),
        ...(sources.length ? [] : ['No source was found or read, so nothing here rests on a source.']),
      ],
      'The agent named none.',
    ),
    '## Sources cited',
    listed(sources.filter(({ id }) => cited.has(id)).map(describe), 'None.'),
    '## Sources that could not be read',
    listed(
      register.failed.map(({ url, reason }) => `<${url}>: ${reason}`),
      'None.',
    ),
    'sources.json lists every source that the tools returned. A citation shows where to look; nobody checked that the source says it.',
  ].join('\n\n');
  const listing = {
    searchConfigured: searchable,
    searchProblems: register.problems,
    sources: sources.map((source) => ({ ...source, isCited: cited.has(source.id) })),
    failed: register.failed,
  };
  return {
    summary: findings.unsupported ? `[unsupported claims] ${findings.text}` : findings.text,
    caveats: [caveat('Contradictions', contra), caveat('Missing evidence', missing)].filter(Boolean).join('\n'),
    note: notes.join(' '),
    report: `${report}\n`,
    sources: `${JSON.stringify(listing, null, 2)}\n`,
  };
}
