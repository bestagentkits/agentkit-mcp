import { type ComponentChild, h } from 'preact';

/**
 * A small Markdown reader for what an agent wrote. The text is untrusted: everything becomes Preact
 * nodes with string children, so HTML in it is shown as text. Only http and https addresses become
 * links, and nothing is ever loaded from it (an image is shown as a link).
 */

/** Lists and quotes deeper than this are shown as text. */
const MAX_DEPTH = 6;
/**
 * A table wider than this is shown as written, as are the tables of a text from the one that takes its
 * cells over the limit: a browser takes too long to lay them out.
 */
const MAX_COLUMNS = 30;
const MAX_CELLS = 1_000;

/** The address when it may be a link, else null. */
export function safeHref(text: string): string | null {
  if (!/^https?:\/\//i.test(text)) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

const link = (key: number, href: string, label: ComponentChild) =>
  h('a', { key, href, target: '_blank', rel: 'noopener noreferrer' }, label);

/** Finds `needle` from `from` on, remembering the last answer so that unmatched marks stay cheap. */
function finder(text: string) {
  const known = new Map<string, number>();
  return (needle: string, from: number): number => {
    let at = known.get(needle);
    if (at === undefined || (at < from && at !== -1)) {
      at = text.indexOf(needle, from);
      known.set(needle, at);
    }
    return at;
  };
}

/** Longer than any address or link label worth following. */
const MAX_LINK = 2_000;
const BARE_URL = /https?:\/\/[^\s<>"'`]{1,2000}/iy;
const WORD = /[\p{L}\p{N}]/u;

/** A bare address ends before the punctuation of its sentence. */
function trimUrl(url: string): string {
  let end = url.length;
  /** Closing brackets that no opening one in the address matches. */
  let unmatched = url.split(')').length - url.split('(').length;
  while (end > 0) {
    const last = url[end - 1] ?? '';
    if (last === ')' && unmatched > 0) unmatched -= 1;
    else if (!'.,;:!?*_~]'.includes(last)) break;
    end -= 1;
  }
  return url.slice(0, end);
}

export function inline(text: string, depth = 0): ComponentChild[] {
  if (depth > MAX_DEPTH) return [text];
  const out: ComponentChild[] = [];
  const find = finder(text);
  let plain = '';
  let key = 0;
  const flush = () => {
    if (plain) out.push(plain);
    plain = '';
  };
  const add = (node: ComponentChild) => {
    flush();
    out.push(node);
  };
  let i = 0;
  while (i < text.length) {
    const char = text[i] as string;
    if (char === '\\' && /[\\`*_[\]()<>#+\-.!~|]/.test(text[i + 1] ?? '')) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (char === '\n') {
      add(h('br', { key: key++ }));
      i += 1;
      continue;
    }
    if (char === '`') {
      const fence = text[i + 1] === '`' ? '``' : '`';
      const end = find(fence, i + fence.length);
      if (end > i) {
        add(h('code', { key: key++ }, text.slice(i + fence.length, end)));
        i = end + fence.length;
        continue;
      }
      plain += fence;
      i += fence.length;
      continue;
    }
    if (char === '[' || (char === '!' && text[i + 1] === '[')) {
      const image = char === '!';
      const open = i + (image ? 1 : 0);
      const close = find('](', open + 1);
      const end = close > open && close - open < MAX_LINK ? find(')', close + 2) : -1;
      if (end > close && end - close < MAX_LINK) {
        const label = text.slice(open + 1, close);
        const target =
          text
            .slice(close + 2, end)
            .trim()
            .split(/\s/)[0] ?? '';
        const href = safeHref(target.replace(/^<|>$/g, ''));
        if (!label.includes('[')) {
          if (href) {
            const shown = image ? [`Image: ${label || href}`] : label ? inline(label, depth + 1) : [href];
            add(link(key++, href, shown));
          } else {
            // Not an address that may be followed: the words stay, with where they pointed.
            plain += target ? `${label} (${target})` : label;
          }
          i = end + 1;
          continue;
        }
      }
    }
    if (char === '<') {
      const end = find('>', i + 1);
      const href = end > i && end - i < MAX_LINK ? safeHref(text.slice(i + 1, end)) : null;
      if (href) {
        add(link(key++, href, text.slice(i + 1, end)));
        i = end + 1;
        continue;
      }
    }
    if ((char === 'h' || char === 'H') && !WORD.test(text[i - 1] ?? '')) {
      BARE_URL.lastIndex = i;
      const url = trimUrl(BARE_URL.exec(text)?.[0] ?? '');
      const href = url ? safeHref(url) : null;
      if (href) {
        add(link(key++, href, url));
        i += url.length;
        continue;
      }
    }
    if (char === '*' || char === '_' || char === '~') {
      const double = text[i + 1] === char;
      const mark = double ? char + char : char;
      // An underscore inside a word, as in file_name, marks nothing.
      const inWord = char === '_' && WORD.test(text[i - 1] ?? '');
      if (!inWord && (char !== '~' || double) && /\S/.test(text[i + mark.length] ?? ' ')) {
        const end = find(mark, i + mark.length + 1);
        if (end > i && !/\s/.test(text[end - 1] ?? '') && !(char === '_' && WORD.test(text[end + mark.length] ?? ''))) {
          const tag = char === '~' ? 'del' : double ? 'strong' : 'em';
          add(h(tag, { key: key++ }, inline(text.slice(i + mark.length, end), depth + 1)));
          i = end + mark.length;
          continue;
        }
      }
      plain += mark;
      i += mark.length;
      continue;
    }
    plain += char;
    i += 1;
  }
  flush();
  return out;
}

const FENCE = /^ {0,3}(```|~~~)/;
const HEADING = /^ {0,3}(#{1,6})\s+([\s\S]*)$/;
const ITEM = /^( *)(?:([-*+])|(\d{1,9})[.)])\s+([\s\S]*)$/;
const QUOTE = /^ {0,3}> ?/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/;
// Each run of spaces has one place in the pattern; two that could share it take far too long.
const DIVIDER = /^ *(?:\| *)?(?::?-+:? *\| *)+(?::?-+:? *)?$/;

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim());

const startsBlock = (line: string) =>
  FENCE.test(line) || HEADING.test(line) || ITEM.test(line) || QUOTE.test(line) || RULE.test(line);

/** The blocks of a text as Preact nodes. An unclosed code fence, as while it streams, runs to the end. */
export function markdown(text: string, depth = 0, budget = { cells: MAX_CELLS }): ComponentChild[] {
  if (depth > MAX_DEPTH) return [h('p', { key: 0 }, text)];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: ComponentChild[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const key = out.length;
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      const body: string[] = [];
      for (i += 1; i < lines.length && !(lines[i] as string).trim().startsWith(fence); i += 1)
        body.push(lines[i] as string);
      i += 1;
      out.push(h('pre', { key, tabIndex: 0 }, body.join('\n')));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      // The page owns the levels above; what an agent writes starts at the third.
      const level = Math.min(6, (heading[1] as string).length + 2);
      out.push(h(`h${level}`, { key }, inline(heading[2] as string)));
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      out.push(h('hr', { key }));
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && QUOTE.test(lines[i] as string); i += 1)
        body.push((lines[i] as string).replace(QUOTE, ''));
      out.push(h('blockquote', { key }, markdown(body.join('\n'), depth + 1, budget)));
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const indent = (item[1] as string).length;
      const ordered = item[3] !== undefined;
      const items: string[][] = [];
      for (; i < lines.length; i += 1) {
        const next = lines[i] as string;
        const match = ITEM.exec(next);
        if (match && (match[1] as string).length <= indent) {
          if ((match[3] !== undefined) !== ordered || (match[1] as string).length < indent) break;
          items.push([match[4] as string]);
        } else if (/^\s/.test(next) && next.trim()) {
          items.at(-1)?.push(next.slice(Math.min(indent + 2, next.length - next.trimStart().length)));
        } else if (!next.trim() && /^(\s+\S|\s*(?:[-*+]|\d{1,9}[.)])\s)/.test(lines[i + 1] ?? '')) {
        } else break;
      }
      out.push(
        h(
          ordered ? 'ol' : 'ul',
          { key, ...(ordered && Number(item[3]) !== 1 && { start: Number(item[3]) }) },
          items.map(([first = '', ...rest], index) =>
            h('li', { key: index }, [
              ...inline(first),
              ...(rest.length ? markdown(rest.join('\n'), depth + 1, budget) : []),
            ]),
          ),
        ),
      );
      continue;
    }
    if (line.includes('|') && DIVIDER.test(lines[i + 1] ?? '') && (lines[i + 1] as string).includes('-')) {
      const head = cells(line);
      const rows: string[][] = [];
      const from = i;
      for (i += 2; i < lines.length && (lines[i] as string).includes('|'); i += 1) rows.push(cells(lines[i] as string));
      const size = head.length * (rows.length + 1);
      if (head.length > MAX_COLUMNS || size > budget.cells) {
        out.push(h('pre', { key, tabIndex: 0 }, lines.slice(from, i).join('\n')));
        continue;
      }
      budget.cells -= size;
      out.push(
        h(
          'div',
          { key, class: 'md-table', tabIndex: 0 },
          h('table', null, [
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                head.map((cell, index) => h('th', { key: index }, inline(cell))),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map((row, r) =>
                h(
                  'tr',
                  { key: r },
                  head.map((_, index) => h('td', { key: index }, inline(row[index] ?? ''))),
                ),
              ),
            ),
          ]),
        ),
      );
      continue;
    }
    const body = [line];
    for (i += 1; i < lines.length && (lines[i] as string).trim() && !startsBlock(lines[i] as string); i += 1)
      body.push(lines[i] as string);
    out.push(h('p', { key }, inline(body.join('\n'))));
  }
  return out;
}
