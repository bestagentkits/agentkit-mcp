import type { ParsedUriTemplate } from '../../catalog/catalog-items.js';

/**
 * RFC 6570 URI template matching for federated resource templates: recover the variable values of
 * one expansion, check each against what its expression type can produce, and expand the template
 * again from them. A read reaches an upstream only for a URI the template really produces from
 * values that cannot rewrite the URI's structure:
 *
 * - Values of `{var}`, `{.var}`, `{/var}`, `{;var}`, `{?var}` and `{&var}` are single URI components:
 *   decoded, they may not contain `:` `/` `?` `#` `[` `]` `@` `\` `%` or a control character, nor be
 *   `.` or `..`.
 * - `{+var}` and `{#var}` may carry reserved characters, but never a `#` (the fragment is one), never
 *   a `?` before the template's query, and before it no `.` or `..` path segment (nor one that
 *   decodes to a `/` or `\`). Such an expression in the authority makes the template unmatchable.
 * - Expanding the template from the recovered values must reproduce the requested text exactly, so
 *   non-canonical encodings (`%2e%2e`, lowercase `%2f`) never match.
 * - The resulting URI keeps the template's scheme and authority (its literal authority, or the
 *   literal text around the expressions of a templated one), and has no `.` or `..` path segment.
 *
 * Only string and list values are recovered; an associative (exploded key/value) expansion does not
 * match. Linear in the length of the text; nothing backtracks.
 */

type Operator = '' | '+' | '#' | '.' | '/' | ';' | '?' | '&';
type Value = string | string[];
type Context = 'authority' | 'path' | 'query' | 'fragment' | 'opaque';

interface VarSpec {
  name: string;
  explode: boolean;
  prefix: number | null;
}

interface Expression {
  operator: Operator;
  vars: VarSpec[];
  /** Where in the URI the expression expands, from the template's literal text before it. */
  context: Context;
}

interface OperatorRules {
  first: string;
  sep: string;
  named: boolean;
  ifEmpty: string;
  reserved: boolean;
}

const OPERATORS: Readonly<Record<Operator, OperatorRules>> = {
  '': { first: '', sep: ',', named: false, ifEmpty: '', reserved: false },
  '+': { first: '', sep: ',', named: false, ifEmpty: '', reserved: true },
  '#': { first: '#', sep: ',', named: false, ifEmpty: '', reserved: true },
  '.': { first: '.', sep: '.', named: false, ifEmpty: '', reserved: false },
  '/': { first: '/', sep: '/', named: false, ifEmpty: '', reserved: false },
  ';': { first: ';', sep: ';', named: true, ifEmpty: '', reserved: false },
  '?': { first: '?', sep: '&', named: true, ifEmpty: '=', reserved: false },
  '&': { first: '&', sep: '&', named: true, ifEmpty: '=', reserved: false },
};

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const RESERVED = /^[:/?#[\]@!$&'()*+,;=]$/;
const PCT = /^%[0-9A-Fa-f]{2}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const COMPONENT_FORBIDDEN = /[:/?#[\]@\\%\u0000-\u001f\u007f]/;
const DOT_SEGMENT = /^\.\.?$/;
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;

function parseExpression(expression: string, context: Context): Expression | null {
  const body = expression.slice(1, -1);
  const operator = (/^[+#./;?&]/.test(body) ? body[0] : '') as Operator;
  const vars: VarSpec[] = [];
  for (const raw of body.slice(operator.length).split(',')) {
    const prefix = /:(\d{1,4})$/.exec(raw);
    const explode = !prefix && raw.endsWith('*');
    const name = prefix ? raw.slice(0, prefix.index) : explode ? raw.slice(0, -1) : raw;
    if (!name) return null;
    vars.push({ name, explode, prefix: prefix ? Number(prefix[1]) : null });
  }
  // A fragment expansion is inside the fragment it opens, wherever the template puts it.
  return { operator, vars, context: operator === '#' ? 'fragment' : context };
}

/** The context after some literal text, starting in `context`. */
function advance(context: Context, literal: string): Context {
  let current = context;
  for (const char of literal) {
    if (current === 'fragment') break;
    if (char === '#') current = 'fragment';
    else if (char === '?') current = 'query';
    else if (char === '/' && current === 'authority') current = 'path';
  }
  return current;
}

/** The context an expression leaves behind, assuming it expands (a prefix operator moves it on). */
function after(expression: Expression): Context {
  const { operator, context } = expression;
  if (context === 'fragment' || operator === '#') return 'fragment';
  if (operator === '?' || operator === '&') return 'query';
  if (operator === '/' && context === 'authority') return 'path';
  return context;
}

/** The template's segments: literal text and expressions, each with the context it expands in. */
function segmentsOf(template: ParsedUriTemplate): Array<{ literal: string } | Expression> | null {
  const first = template.parts[0];
  if (!first || !('literal' in first) || !SCHEME.test(first.literal)) return null;
  const scheme = SCHEME.exec(first.literal)?.[0] ?? '';
  let context: Context = first.literal.startsWith('//', scheme.length) ? 'authority' : 'opaque';
  const segments: Array<{ literal: string } | Expression> = [];
  for (const [index, part] of template.parts.entries()) {
    if ('literal' in part) {
      const text = index === 0 ? part.literal.slice(scheme.length + (context === 'authority' ? 2 : 0)) : part.literal;
      context = advance(context === 'opaque' && text.startsWith('/') ? 'path' : context, text);
      segments.push(part);
      continue;
    }
    const expression = parseExpression(part.expression, context);
    if (!expression) return null;
    // A reserved expansion in the authority could replace the host: no expansion of it is trusted.
    if (context === 'authority' && expression.operator === '+') return null;
    segments.push(expression);
    context = after(expression);
  }
  return segments;
}

function hex(char: string): string {
  return `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
}

/** RFC 6570 encoding of one value: unreserved kept, reserved and pct-triplets kept when allowed. */
function encode(value: string, reserved: boolean): string | null {
  try {
    if (!reserved) return encodeURIComponent(value).replace(/[!'()*]/g, hex);
    return value.replace(/%[0-9A-Fa-f]{2}|[^%]+|%/g, (token) =>
      PCT.test(token)
        ? token
        : token === '%'
          ? '%25'
          : encodeURIComponent(token).replace(/%(3A|2F|3F|23|5B|5D|40|24|26|2B|2C|3B|3D)/g, (match) =>
              decodeURIComponent(match),
            ),
    );
  } catch {
    // A lone surrogate has no UTF-8 encoding.
    return null;
  }
}

/** The RFC 6570 expansion of one expression from `values`, or null when a value cannot expand. */
function expandExpression(expression: Expression, values: ReadonlyMap<string, Value>): string | null {
  const rules = OPERATORS[expression.operator];
  const parts: string[] = [];
  for (const spec of expression.vars) {
    const value = values.get(spec.name);
    if (value === undefined || (Array.isArray(value) && value.length === 0)) continue;
    const named = (encoded: string) =>
      rules.named ? `${spec.name}${encoded === '' ? rules.ifEmpty : `=${encoded}`}` : encoded;
    if (typeof value === 'string') {
      const text = spec.prefix === null ? value : Array.from(value).slice(0, spec.prefix).join('');
      const encoded = encode(text, rules.reserved);
      if (encoded === null) return null;
      parts.push(named(encoded));
      continue;
    }
    if (spec.prefix !== null) return null;
    const encoded = value.map((item) => encode(item, rules.reserved));
    if (encoded.some((item) => item === null)) return null;
    const items = encoded as string[];
    if (!spec.explode) parts.push(rules.named ? `${spec.name}=${items.join(',')}` : items.join(','));
    else parts.push(items.map(named).join(rules.sep));
  }
  return parts.length === 0 ? '' : rules.first + parts.join(rules.sep);
}

/** Whether `text[at]` may appear raw in this expression's expansion, and how long that token is. */
function tokenAt(text: string, at: number, expression: Expression): number {
  if (text[at] === '%') return PCT.test(text.slice(at, at + 3)) ? 3 : 0;
  const char = text[at] ?? '';
  if (UNRESERVED.test(char)) return 1;
  const rules = OPERATORS[expression.operator];
  if (rules.reserved) {
    if (!RESERVED.test(char) || char === '#') return 0;
    return char === '?' && expression.context !== 'query' && expression.context !== 'fragment' ? 0 : 1;
  }
  return char === ',' || char === rules.sep || (rules.named && char === '=') ? 1 : 0;
}

/** A decoded component value, or null when it does not decode or could change the URI's structure. */
function component(raw: string): string | null {
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return COMPONENT_FORBIDDEN.test(value) || DOT_SEGMENT.test(value) ? null : value;
}

/** A reserved value, refused when it could leave its place in the URI. */
function reservedValue(raw: string, context: Context): string | null {
  if (raw.includes('#')) return null;
  if (context !== 'path' && context !== 'opaque') return raw;
  for (const segment of raw.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (DOT_SEGMENT.test(decoded) || /[/\\]/.test(decoded)) return null;
  }
  return raw;
}

/** One value as the operator allows it, or null. */
function allowedValue(raw: string, expression: Expression): string | null {
  return OPERATORS[expression.operator].reserved ? reservedValue(raw, expression.context) : component(raw);
}

function listOf(chunk: string, expression: Expression): Value | null {
  const items = chunk.split(',').map((item) => allowedValue(item, expression));
  if (items.some((item) => item === null)) return null;
  return items.length === 1 ? (items[0] as string) : (items as string[]);
}

/**
 * Read one expression's expansion at `start`: its prefix (when the operator has one), then the
 * longest run of characters its expansion may contain, split into its variables' values.
 */
function readExpression(
  text: string,
  start: number,
  expression: Expression,
): { end: number; values: Array<[string, Value]> } | null {
  const rules = OPERATORS[expression.operator];
  let position = start;
  if (rules.first) {
    if (text[position] !== rules.first) return { end: start, values: [] };
    position += 1;
  }
  let end = position;
  for (let length = tokenAt(text, end, expression); length > 0; length = tokenAt(text, end, expression)) {
    end += length;
  }
  const chunks = text.slice(position, end).split(rules.sep);
  const values: Array<[string, Value]> = [];
  if (rules.named) {
    let consumed = position;
    for (const [index, chunk] of chunks.entries()) {
      const equals = chunk.indexOf('=');
      const name = equals < 0 ? chunk : chunk.slice(0, equals);
      const spec = expression.vars.find((candidate) => candidate.name === name);
      // A name of no variable here starts the next expression (`{?x}{&y}`), never the first chunk.
      if (!spec && index > 0) return { end: consumed, values };
      if (!spec || (equals < 0 && rules.ifEmpty !== '')) return null;
      consumed += (index > 0 ? rules.sep.length : 0) + chunk.length;
      const raw = equals < 0 ? '' : chunk.slice(equals + 1);
      const existing = values.find(([seen]) => seen === name);
      if (spec.explode) {
        const item = allowedValue(raw, expression);
        if (item === null) return null;
        if (existing) (existing[1] as string[]).push(item);
        else values.push([name, [item]]);
        continue;
      }
      if (existing) return null;
      const value = listOf(raw, expression);
      if (value === null) return null;
      values.push([name, value]);
    }
    return { end, values };
  }
  let next = 0;
  for (const [index, spec] of expression.vars.entries()) {
    if (next >= chunks.length) break;
    const remaining = expression.vars.length - index - 1;
    // An exploded variable, or the last one, takes every chunk the later variables do not need.
    const take = spec.explode || remaining === 0 ? Math.max(1, chunks.length - next - remaining) : 1;
    const taken = chunks.slice(next, next + take);
    next += take;
    if (!spec.explode && rules.sep !== ',') {
      // `{.x}` and `{/x}` separate variables by their own separator and list items by commas.
      const value = listOf(taken.join(rules.sep), expression);
      if (value === null) return null;
      values.push([spec.name, value]);
      continue;
    }
    if (!spec.explode && taken.length === 1) {
      const value = allowedValue(taken[0] as string, expression);
      if (value === null) return null;
      values.push([spec.name, value]);
      continue;
    }
    const items = taken.map((item) => allowedValue(item, expression));
    if (items.some((item) => item === null)) return null;
    values.push([spec.name, items as string[]]);
  }
  return next < chunks.length ? null : { end, values };
}

function sameValue(a: Value, b: Value): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** Scheme and authority of a URI (null authority when it has none). */
function origin(uri: string): { scheme: string; authority: string | null; rest: string } | null {
  const scheme = SCHEME.exec(uri)?.[1];
  if (scheme === undefined) return null;
  const tail = uri.slice(scheme.length + 1);
  if (!tail.startsWith('//')) return { scheme, authority: null, rest: tail };
  const end = tail.slice(2).search(/[/?#]/);
  const authority = end < 0 ? tail.slice(2) : tail.slice(2, end + 2);
  return { scheme, authority, rest: end < 0 ? '' : tail.slice(end + 2) };
}

/** Whether the expanded URI keeps the template's scheme and authority and has no dot-segment. */
function keepsStructure(uri: string, segments: ReadonlyArray<{ literal: string } | Expression>): boolean {
  const result = origin(uri);
  const first = segments[0];
  const fixed = first && 'literal' in first ? origin(first.literal) : null;
  if (!result || !fixed || result.scheme !== fixed.scheme) return false;
  if ((result.authority === null) !== (fixed.authority === null)) return false;
  if (fixed.authority !== null && result.authority !== null) {
    const literalEnd = first && 'literal' in first ? first.literal.slice(fixed.scheme.length + 3) : '';
    const closed = /[/?#]/.test(literalEnd);
    if (closed && result.authority !== fixed.authority) return false;
    if (!closed) {
      // A templated authority: the literal text before and after its expressions must stay in place.
      const suffix = authoritySuffix(segments);
      if (
        !result.authority.startsWith(fixed.authority) ||
        !result.authority.endsWith(suffix) ||
        (result.authority.includes('@') && !`${fixed.authority}${suffix}`.includes('@'))
      ) {
        return false;
      }
    }
  }
  const path = result.rest.split(/[?#]/, 1)[0] ?? '';
  return path.split('/').every((segment) => {
    try {
      return !DOT_SEGMENT.test(decodeURIComponent(segment));
    } catch {
      return false;
    }
  });
}

/** The literal text that ends a templated authority: after its last expression, up to `/`, `?` or `#`. */
function authoritySuffix(segments: ReadonlyArray<{ literal: string } | Expression>): string {
  let suffix = '';
  for (const segment of segments.slice(1)) {
    if (!('literal' in segment)) {
      if (segment.context !== 'authority') break;
      suffix = '';
      continue;
    }
    const end = segment.literal.search(/[/?#]/);
    suffix += end < 0 ? segment.literal : segment.literal.slice(0, end);
    if (end >= 0) break;
  }
  return suffix;
}

/**
 * Whether any expansion of `template` can match: false for a template without a literal scheme
 * first (`{scheme}://...`, `{+uri}`), with a reserved expression in the authority, or with an
 * expression RFC 6570 does not define. Such a template is never listed or completed.
 */
export function isMatchableUriTemplate(template: ParsedUriTemplate): boolean {
  return segmentsOf(template) !== null;
}

/**
 * The URI `template` produces for the values a host expanded into `text`, where `encodeLiteral`
 * gives the form literal text takes in `text` (percent-encoded in a wrapped template). Null when
 * `text` is not exactly such an expansion, a value breaks its expression's rules, or the URI would
 * leave the template's scheme, authority or path.
 */
export function matchUriTemplate(
  text: string,
  template: ParsedUriTemplate,
  encodeLiteral: (literal: string) => string,
): string | null {
  const segments = segmentsOf(template);
  if (!segments) return null;
  const values = new Map<string, Value>();
  let position = 0;
  for (const [index, segment] of segments.entries()) {
    if ('literal' in segment) {
      const encoded = encodeLiteral(segment.literal);
      if (!text.startsWith(encoded, position)) return null;
      position += encoded.length;
      continue;
    }
    // Stop the expressions of one gap where the next literal text starts (its leftmost occurrence).
    const nextLiteral = segments.slice(index + 1).find((candidate) => 'literal' in candidate);
    let limit = text.length;
    if (nextLiteral && 'literal' in nextLiteral) {
      const encoded = encodeLiteral(nextLiteral.literal);
      const isLast = segments.indexOf(nextLiteral) === segments.length - 1;
      limit = isLast ? text.length - encoded.length : text.indexOf(encoded, position);
      if (limit < position) return null;
    }
    const read = readExpression(text.slice(0, limit), position, segment);
    if (!read) return null;
    for (const [name, value] of read.values) {
      const known = values.get(name);
      if (known !== undefined && !sameValue(known, value)) return null;
      values.set(name, value);
    }
    position = read.end;
  }
  if (position !== text.length) return null;
  const expand = (literal: (text: string) => string) => {
    let out = '';
    for (const segment of segments) {
      const piece = 'literal' in segment ? literal(segment.literal) : expandExpression(segment, values);
      if (piece === null) return null;
      out += piece;
    }
    return out;
  };
  if (expand(encodeLiteral) !== text) return null;
  const uri = expand((literal) => literal);
  return uri !== null && keepsStructure(uri, segments) ? uri : null;
}
