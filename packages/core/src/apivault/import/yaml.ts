import { IMPORT_LIMITS, ImportError } from './types.js';

/**
 * A bounded, safe YAML 1.2 subset reader for import documents (OpenAPI files are usually YAML).
 * It reads one document of block mappings and sequences, flow collections, plain, quoted and block
 * scalars, and comments, with the core schema's nulls, booleans and numbers. Anything that can make
 * a small document expand or change meaning is refused instead of interpreted: anchors and aliases
 * (the "billion laughs" expansion), tags, merge keys, complex keys, directives and several documents
 * in one stream. Keys are always strings and duplicate keys are refused. Depth and size are bounded
 * while reading, so a hostile document fails fast. Error messages carry line numbers, never values.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const fail = (line: number, message: string): never => {
  throw new ImportError('invalid_import', `YAML line ${line + 1}: ${message}`);
};

const isBlank = (line: string) => /^\s*(#.*)?$/.test(line);
const indentOf = (line: string) => line.length - line.trimStart().length;

/** Strip a trailing comment (`#` after whitespace, outside quotes) and trailing whitespace. */
function stripComment(text: string): string {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (quote === "'" && char === "'" && text[index + 1] === "'") index++;
      else if (quote === '"' && char === '\\') index++;
      else if (char === quote) quote = null;
      continue;
    }
    if ((char === '"' || char === "'") && (index === 0 || /[\s[{,:]/.test(text[index - 1] ?? ''))) quote = char;
    else if (char === '#' && (index === 0 || /\s/.test(text[index - 1] ?? ''))) return text.slice(0, index).trimEnd();
  }
  return text.trimEnd();
}

function setKey(target: Record<string, Json>, key: string, value: Json, line: number): void {
  if (Object.hasOwn(target, key)) fail(line, 'a key appears twice in one mapping');
  // An own data property even for `__proto__`: never a prototype change.
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** The core schema's resolution of a plain scalar. */
function plainScalar(text: string): Json {
  if (text === '' || text === '~' || /^(null|Null|NULL)$/.test(text)) return null;
  if (/^(true|True|TRUE)$/.test(text)) return true;
  if (/^(false|False|FALSE)$/.test(text)) return false;
  if (/^[-+]?[0-9]+$/.test(text)) {
    const value = Number(text);
    return Number.isSafeInteger(value) ? value : text;
  }
  if (/^0x[0-9a-fA-F]+$/.test(text)) return Number.parseInt(text.slice(2), 16);
  if (/^0o[0-7]+$/.test(text)) return Number.parseInt(text.slice(2), 8);
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(text)) {
    const value = Number(text);
    return Number.isFinite(value) ? value : text;
  }
  return text;
}

const ESCAPES: Record<string, string> = {
  '0': '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  '\t': '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\u0085',
  _: '\u00a0',
  L: '\u2028',
  P: '\u2029',
};

/** Fold the lines of a multi-line quoted scalar: a line break is a space, an empty line a newline. */
function foldQuoted(raw: string): string {
  const lines = raw.split('\n');
  if (lines.length === 1) return raw;
  let out = (lines[0] ?? '').trimEnd();
  let pendingBreaks = 0;
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    if (trimmed === '') {
      pendingBreaks++;
      continue;
    }
    out += pendingBreaks > 0 ? '\n'.repeat(pendingBreaks) : out.endsWith('\\\n') ? '' : ' ';
    out += trimmed;
    pendingBreaks = 0;
  }
  return out;
}

function unescapeDouble(body: string, line: number): string {
  let out = '';
  for (let index = 0; index < body.length; index++) {
    const char = body[index] as string;
    if (char !== '\\') {
      out += char;
      continue;
    }
    const next = body[++index] ?? '';
    if (next === '\n') continue;
    const width = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : 0;
    if (width > 0) {
      const hex = body.slice(index + 1, index + 1 + width);
      if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) fail(line, 'a malformed escape in a quoted string');
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff) fail(line, 'an escape outside Unicode');
      out += String.fromCodePoint(code);
      index += width;
      continue;
    }
    const mapped = ESCAPES[next];
    if (mapped === undefined) fail(line, 'an unknown escape in a quoted string');
    out += mapped;
  }
  return out;
}

class Reader {
  private nodes = 0;
  constructor(private readonly lines: string[]) {}

  private count(): void {
    if (++this.nodes > IMPORT_LIMITS.maxNodes) {
      throw new ImportError('import_too_complex', `The document holds more than ${IMPORT_LIMITS.maxNodes} values`);
    }
  }

  private guardDepth(depth: number, line: number): void {
    if (depth > IMPORT_LIMITS.maxDepth) {
      throw new ImportError(
        'import_too_complex',
        `YAML line ${line + 1}: nests deeper than ${IMPORT_LIMITS.maxDepth} levels`,
      );
    }
  }

  /** The index of the next line that is not blank or a comment, from `from`. */
  nextSignificant(from: number): number {
    let index = from;
    while (index < this.lines.length && isBlank(this.lines[index] as string)) index++;
    return index;
  }

  document(): { value: Json; end: number } {
    let index = this.nextSignificant(0);
    const first = this.lines[index];
    if (first?.startsWith('%')) fail(index, 'directives are not supported');
    if (first !== undefined && /^---(\s|$)/.test(first)) {
      const rest = stripComment(first.slice(3).trim());
      if (rest !== '') fail(index, 'content on the document start line is not supported');
      index = this.nextSignificant(index + 1);
    }
    if (index >= this.lines.length) return { value: null, end: index };
    const { value, next } = this.block(index, -1, 0);
    let end = this.nextSignificant(next);
    if (end < this.lines.length && /^\.\.\.(\s|$)/.test(this.lines[end] as string)) {
      end = this.nextSignificant(end + 1);
    }
    if (end < this.lines.length) {
      fail(end, /^---/.test(this.lines[end] as string) ? 'only one document is supported' : 'unexpected content');
    }
    return { value, end };
  }

  /** A block node starting at line `index`, which must be indented more than `parent`. */
  block(index: number, parent: number, depth: number): { value: Json; next: number } {
    this.guardDepth(depth, index);
    const line = this.lines[index] as string;
    const indent = indentOf(line);
    if (line.slice(0, indent).includes('\t')) fail(index, 'tabs are not allowed in indentation');
    if (indent <= parent) return { value: null, next: index };
    const content = stripComment(line.slice(indent));
    if (content === '-' || content.startsWith('- ')) return this.sequence(index, indent, depth);
    if (this.keyEnd(content, index) !== null) return this.mapping(index, indent, depth);
    return this.scalarAt(index, indent, content, parent, depth);
  }

  /**
   * Where a block mapping key ends (the index of its `:`), or null when `content` is not `key: ...`.
   * Complex keys (`? `), and keys that are flow collections, are refused.
   */
  keyEnd(content: string, line: number): number | null {
    if (content.startsWith('? ') || content === '?') fail(line, 'complex keys are not supported');
    const first = content[0];
    if (first === '"' || first === "'") {
      const close = this.quoteEnd(content, 0);
      if (close === null) return null;
      const after = content.slice(close + 1).trimStart();
      if (!after.startsWith(':')) return null;
      const colon = content.length - after.length;
      const following = content[colon + 1];
      return following === undefined || following === ' ' || following === '\t' ? colon : null;
    }
    if (first === '[' || first === '{' || first === '-' || first === '#') return null;
    for (let index = 0; index < content.length; index++) {
      if (content[index] !== ':') continue;
      const following = content[index + 1];
      if (following === undefined || following === ' ' || following === '\t') return index;
    }
    return null;
  }

  /** The index of the closing quote of the quoted scalar opening at `start`, on this line only. */
  quoteEnd(text: string, start: number): number | null {
    const quote = text[start];
    for (let index = start + 1; index < text.length; index++) {
      const char = text[index];
      if (quote === '"' && char === '\\') {
        index++;
        continue;
      }
      if (char === quote) {
        if (quote === "'" && text[index + 1] === "'") {
          index++;
          continue;
        }
        return index;
      }
    }
    return null;
  }

  mapping(index: number, indent: number, depth: number): { value: Json; next: number } {
    const out: Record<string, Json> = {};
    let entries = 0;
    let at = index;
    for (;;) {
      at = this.nextSignificant(at);
      if (at >= this.lines.length) break;
      const line = this.lines[at] as string;
      const lineIndent = indentOf(line);
      if (lineIndent < indent) break;
      if (/^(---|\.\.\.)(\s|$)/.test(line)) break;
      if (lineIndent > indent) fail(at, 'unexpected indentation');
      const content = stripComment(line.slice(indent));
      const colon = this.keyEnd(content, at);
      if (colon === null) fail(at, 'expected "key: value" in a mapping');
      const rawKey = content.slice(0, colon as number).trimEnd();
      const key = this.keyText(rawKey, at);
      if (key === '<<') fail(at, 'merge keys are not supported');
      if (++entries > IMPORT_LIMITS.maxCollectionItems) {
        throw new ImportError(
          'import_too_complex',
          `An object holds more than ${IMPORT_LIMITS.maxCollectionItems} entries`,
        );
      }
      this.count();
      const rest = content.slice((colon as number) + 1).trim();
      const { value, next } = this.valueAfter(at, indent, rest, depth + 1, true);
      setKey(out, key, value, at);
      at = next;
    }
    return { value: out, next: at };
  }

  keyText(raw: string, line: number): string {
    if (raw.startsWith('"')) return unescapeDouble(raw.slice(1, -1), line);
    if (raw.startsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
    if (/^[&*!|>%@`]/.test(raw)) fail(line, 'anchors, aliases, tags and reserved indicators are not supported');
    return raw;
  }

  sequence(index: number, indent: number, depth: number): { value: Json; next: number } {
    const out: Json[] = [];
    let at = index;
    for (;;) {
      at = this.nextSignificant(at);
      if (at >= this.lines.length) break;
      const line = this.lines[at] as string;
      const lineIndent = indentOf(line);
      if (lineIndent < indent) break;
      if (lineIndent > indent) fail(at, 'unexpected indentation');
      const content = stripComment(line.slice(indent));
      if (!(content === '-' || content.startsWith('- '))) break;
      if (out.length >= IMPORT_LIMITS.maxCollectionItems) {
        throw new ImportError(
          'import_too_complex',
          `An array holds more than ${IMPORT_LIMITS.maxCollectionItems} entries`,
        );
      }
      this.count();
      const item = content.slice(1);
      const trimmed = item.trimStart();
      if (trimmed === '') {
        const nested = this.nextSignificant(at + 1);
        if (nested < this.lines.length && indentOf(this.lines[nested] as string) > indent) {
          const { value, next } = this.block(nested, indent, depth + 1);
          out.push(value);
          at = next;
        } else {
          out.push(null);
          at++;
        }
        continue;
      }
      // The item's content starts a node at its own column: re-read this line from there.
      const column = indent + 1 + (item.length - trimmed.length);
      this.lines[at] = ' '.repeat(column) + line.slice(column);
      const { value, next } = this.block(at, indent, depth + 1);
      out.push(value);
      at = next;
    }
    return { value: out, next: at };
  }

  /**
   * The value after `key:` (or of a node that starts mid-line): empty (a nested block, or null),
   * a block scalar, a quoted or flow scalar (possibly over several lines) or a plain scalar.
   */
  valueAfter(
    index: number,
    indent: number,
    rest: string,
    depth: number,
    inMapping: boolean,
  ): { value: Json; next: number } {
    this.guardDepth(depth, index);
    if (rest === '') {
      const nested = this.nextSignificant(index + 1);
      if (nested >= this.lines.length) return { value: null, next: nested };
      const nestedLine = this.lines[nested] as string;
      const nestedIndent = indentOf(nestedLine);
      const nestedContent = stripComment(nestedLine.slice(nestedIndent));
      // A sequence may sit at the key's own indentation.
      if (inMapping && nestedIndent === indent && (nestedContent === '-' || nestedContent.startsWith('- '))) {
        return this.sequence(nested, indent, depth);
      }
      if (nestedIndent > indent) return this.block(nested, indent, depth);
      return { value: null, next: index + 1 };
    }
    return this.scalarAt(index, indent, rest, indent, depth, true);
  }

  scalarAt(
    index: number,
    indent: number,
    content: string,
    parent: number,
    depth: number,
    afterKey = false,
  ): { value: Json; next: number } {
    this.count();
    const first = content[0];
    if (first === '&' || first === '*' || first === '!') {
      fail(index, 'anchors, aliases and tags are not supported');
    }
    if (first === '|' || first === '>') return this.blockScalar(index, content, parent);
    if (first === '"' || first === "'") return this.quoted(index, content);
    if (first === '[' || first === '{') return this.flowAt(index, content, depth);
    if (first === '@' || first === '`' || first === '%') fail(index, 'a reserved indicator starts a scalar');
    // A plain scalar, continued on following lines indented more than its parent.
    const parts = [content];
    let at = index + 1;
    let breaks = 0;
    const floor = afterKey ? indent : parent;
    while (at < this.lines.length) {
      const line = this.lines[at] as string;
      if (/^\s*$/.test(line)) {
        breaks++;
        at++;
        continue;
      }
      if (indentOf(line) <= floor || /^\s*#/.test(line)) break;
      const text = stripComment(line.trim());
      if (this.keyEnd(text, at) !== null || text.startsWith('- ')) break;
      parts.push(breaks > 0 ? `${'\n'.repeat(breaks)}${text}` : ` ${text}`);
      breaks = 0;
      at++;
    }
    const joined = parts.join('');
    return { value: parts.length === 1 ? plainScalar(joined) : joined, next: at - breaks };
  }

  quoted(index: number, content: string): { value: Json; next: number } {
    const quote = content[0] as string;
    let text = content;
    let at = index;
    let close = this.quoteEnd(text, 0);
    while (close === null) {
      at++;
      if (at >= this.lines.length) fail(index, 'an unterminated quoted string');
      text += `\n${this.lines[at] as string}`;
      close = this.quoteEnd(text, 0);
    }
    const after = stripComment(text.slice((close as number) + 1)).trim();
    if (after !== '') fail(at, 'unexpected content after a quoted string');
    const body = foldQuoted(text.slice(1, close as number));
    const value = quote === '"' ? unescapeDouble(body, index) : body.replaceAll("''", "'");
    return { value, next: at + 1 };
  }

  blockScalar(index: number, content: string, parent: number): { value: Json; next: number } {
    const header = /^([|>])([-+]?)([1-9]?)([-+]?)$/.exec(content.trim());
    if (!header) fail(index, 'a malformed block scalar header');
    const [, style, chompA, digit, chompB] = header as RegExpExecArray;
    const chomp = chompA || chompB;
    let contentIndent = digit ? Math.max(parent, 0) + Number(digit) : -1;
    const lines: string[] = [];
    let at = index + 1;
    while (at < this.lines.length) {
      const line = this.lines[at] as string;
      if (/^\s*$/.test(line)) {
        lines.push('');
        at++;
        continue;
      }
      const lineIndent = indentOf(line);
      if (contentIndent < 0) {
        if (lineIndent <= parent) break;
        contentIndent = lineIndent;
      }
      if (lineIndent < contentIndent) break;
      lines.push(line.slice(contentIndent));
      at++;
    }
    let trailing = 0;
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
      trailing++;
    }
    let text: string;
    if (style === '|') text = lines.join('\n');
    else {
      text = '';
      let previousMore = false;
      lines.forEach((line, position) => {
        const more = line.startsWith(' ') || line.startsWith('\t');
        if (position === 0) text = line;
        else if (line === '') text += '\n';
        else if (more || previousMore || text.endsWith('\n')) text += `${text.endsWith('\n') ? '' : '\n'}${line}`;
        else text += ` ${line}`;
        previousMore = more;
      });
    }
    if (lines.length > 0) {
      if (chomp === '+') text += '\n'.repeat(trailing + 1);
      else if (chomp !== '-') text += '\n';
    }
    return { value: text, next: at };
  }

  /** A flow collection starting at line `index`, possibly continued over several lines. */
  flowAt(index: number, content: string, depth: number): { value: Json; next: number } {
    let text = content;
    let at = index;
    // Gather lines until the brackets balance (outside quotes).
    for (;;) {
      const balance = flowBalance(text);
      if (balance === 0) break;
      at++;
      if (at >= this.lines.length) fail(index, 'an unterminated flow collection');
      text += ` ${stripComment((this.lines[at] as string).trim())}`;
    }
    const flow = new FlowReader(text, index, depth, () => this.count());
    const value = flow.value();
    flow.end();
    return { value, next: at + 1 };
  }
}

/** Open brackets minus closed ones, outside quoted strings. */
function flowBalance(text: string): number {
  let balance = 0;
  let quote: string | null = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (quote === '"' && char === '\\') index++;
      else if (char === quote) {
        if (quote === "'" && text[index + 1] === "'") index++;
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '{') balance++;
    else if (char === ']' || char === '}') balance--;
  }
  return balance;
}

/** A recursive reader of one flow collection (`[a, b]`, `{k: v}`), with bounded depth. */
class FlowReader {
  private at = 0;
  constructor(
    private readonly text: string,
    private readonly line: number,
    private readonly depth: number,
    private readonly counted: () => void,
  ) {}

  private skip(): void {
    while (this.at < this.text.length && /\s/.test(this.text[this.at] as string)) this.at++;
  }

  end(): void {
    this.skip();
    if (this.at < this.text.length) fail(this.line, 'unexpected content after a flow collection');
  }

  value(depth = this.depth): Json {
    if (depth > IMPORT_LIMITS.maxDepth) {
      throw new ImportError(
        'import_too_complex',
        `YAML line ${this.line + 1}: nests deeper than ${IMPORT_LIMITS.maxDepth} levels`,
      );
    }
    this.counted();
    this.skip();
    const char = this.text[this.at];
    if (char === '[') return this.list(depth);
    if (char === '{') return this.map(depth);
    if (char === '"' || char === "'") return this.quotedValue();
    if (char === '&' || char === '*' || char === '!') fail(this.line, 'anchors, aliases and tags are not supported');
    return plainScalar(this.plain(false));
  }

  private plain(isKey: boolean): string {
    const start = this.at;
    while (this.at < this.text.length) {
      const char = this.text[this.at] as string;
      if (char === ',' || char === ']' || char === '}' || char === '[' || char === '{') break;
      if (char === ':' && (isKey || /[\s,\]}]/.test(this.text[this.at + 1] ?? ' '))) break;
      this.at++;
    }
    return this.text.slice(start, this.at).trim();
  }

  private quotedValue(): string {
    const quote = this.text[this.at] as string;
    let index = this.at + 1;
    let raw = '';
    for (; index < this.text.length; index++) {
      const char = this.text[index] as string;
      if (quote === '"' && char === '\\') {
        raw += char + (this.text[index + 1] ?? '');
        index++;
        continue;
      }
      if (char === quote) {
        if (quote === "'" && this.text[index + 1] === "'") {
          raw += "''";
          index++;
          continue;
        }
        break;
      }
      raw += char;
    }
    if (index >= this.text.length) fail(this.line, 'an unterminated quoted string');
    this.at = index + 1;
    return quote === '"' ? unescapeDouble(raw, this.line) : raw.replaceAll("''", "'");
  }

  private list(depth: number): Json[] {
    this.at++;
    const out: Json[] = [];
    for (;;) {
      this.skip();
      if (this.text[this.at] === ']') {
        this.at++;
        return out;
      }
      if (out.length >= IMPORT_LIMITS.maxCollectionItems) {
        throw new ImportError(
          'import_too_complex',
          `An array holds more than ${IMPORT_LIMITS.maxCollectionItems} entries`,
        );
      }
      out.push(this.value(depth + 1));
      this.skip();
      const next = this.text[this.at];
      if (next === ',') this.at++;
      else if (next !== ']') fail(this.line, 'expected "," or "]" in a flow sequence');
    }
  }

  private map(depth: number): Record<string, Json> {
    this.at++;
    const out: Record<string, Json> = {};
    let entries = 0;
    for (;;) {
      this.skip();
      if (this.text[this.at] === '}') {
        this.at++;
        return out;
      }
      if (++entries > IMPORT_LIMITS.maxCollectionItems) {
        throw new ImportError(
          'import_too_complex',
          `An object holds more than ${IMPORT_LIMITS.maxCollectionItems} entries`,
        );
      }
      const char = this.text[this.at];
      if (char === '[' || char === '{' || char === '?') fail(this.line, 'complex keys are not supported');
      const key = char === '"' || char === "'" ? this.quotedValue() : this.plain(true);
      if (/^[&*!]/.test(key)) fail(this.line, 'anchors, aliases and tags are not supported');
      if (key === '<<') fail(this.line, 'merge keys are not supported');
      this.skip();
      let value: Json = null;
      if (this.text[this.at] === ':') {
        this.at++;
        this.skip();
        const next = this.text[this.at];
        value = next === ',' || next === '}' ? null : this.value(depth + 1);
      }
      setKey(out, key, value, this.line);
      this.skip();
      const next = this.text[this.at];
      if (next === ',') this.at++;
      else if (next !== '}') fail(this.line, 'expected "," or "}" in a flow mapping');
    }
  }
}

/** Parse one YAML document of the supported subset into JSON-compatible values. */
export function parseYaml(text: string): unknown {
  const source = text.startsWith('\ufeff') ? text.slice(1) : text;
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  return new Reader(lines).document().value;
}
