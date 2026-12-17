import {
  type Budget,
  deepEqual,
  invalid,
  isObject,
  measureOutput,
  newObject,
  objectValues,
  ownMember,
  type ProjectionLimits,
  readQuoted,
  safeInteger,
  sliceIndices,
  tooComplex,
} from './projection-core.js';

/**
 * A JMESPath subset (https://jmespath.org/specification.html): identifiers (bare and quoted),
 * sub-expressions, index and slice expressions, wildcard and list projections, flatten, multiselect
 * lists and hashes, filter projections with comparators and `&&`, `||`, `!`, pipes, literals
 * (`` `json` `` and `'raw'`), `@`, and the functions `length`, `keys`, `contains`, `starts_with`,
 * `to_string` and `sort_by` (with `&expression`). The parser is the specification's Pratt parser;
 * the interpreter follows the specification's null-propagation rules.
 */

type TokenType =
  | 'eof'
  | 'identifier'
  | 'quoted'
  | 'literal'
  | 'number'
  | 'dot'
  | 'star'
  | 'flatten'
  | 'filter'
  | 'lbracket'
  | 'rbracket'
  | 'lbrace'
  | 'rbrace'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'colon'
  | 'pipe'
  | 'or'
  | 'and'
  | 'not'
  | 'expref'
  | 'current'
  | 'eq'
  | 'ne'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte';

interface Token {
  type: TokenType;
  start: number;
  value?: unknown;
}

const SIMPLE: Record<string, TokenType> = {
  '.': 'dot',
  '*': 'star',
  ']': 'rbracket',
  '{': 'lbrace',
  '}': 'rbrace',
  '(': 'lparen',
  ')': 'rparen',
  ',': 'comma',
  ':': 'colon',
  '@': 'current',
};

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/y;
const INTEGER = /-?\d+/y;

function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const sticky = (pattern: RegExp): string | null => {
    pattern.lastIndex = i;
    const match = pattern.exec(source);
    return match ? match[0] : null;
  };
  while (i < source.length) {
    const char = source[i] as string;
    const start = i;
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      i += 1;
      continue;
    }
    const simple = Object.hasOwn(SIMPLE, char) ? SIMPLE[char] : undefined;
    if (simple) {
      tokens.push({ type: simple, start });
      i += 1;
      continue;
    }
    const two = source.slice(i, i + 2);
    const pair: Record<string, TokenType> = {
      '[]': 'flatten',
      '[?': 'filter',
      '||': 'or',
      '&&': 'and',
      '==': 'eq',
      '!=': 'ne',
      '<=': 'lte',
      '>=': 'gte',
    };
    if (Object.hasOwn(pair, two)) {
      tokens.push({ type: pair[two] as TokenType, start });
      i += 2;
      continue;
    }
    const single: Record<string, TokenType> = {
      '[': 'lbracket',
      '|': 'pipe',
      '&': 'expref',
      '!': 'not',
      '<': 'lt',
      '>': 'gt',
    };
    if (Object.hasOwn(single, char)) {
      tokens.push({ type: single[char] as TokenType, start });
      i += 1;
      continue;
    }
    const identifier = sticky(IDENTIFIER);
    if (identifier !== null) {
      tokens.push({ type: 'identifier', start, value: identifier });
      i += identifier.length;
      continue;
    }
    const integer = sticky(INTEGER);
    if (integer !== null) {
      tokens.push({ type: 'number', start, value: safeInteger(integer, start) });
      i += integer.length;
      continue;
    }
    if (char === '"') {
      const { value, end } = readQuoted(source, i, '"');
      tokens.push({ type: 'quoted', start, value });
      i = end;
      continue;
    }
    if (char === "'") {
      // A raw string literal: only \' and \\ are escapes.
      let value = '';
      let j = i + 1;
      for (; j < source.length && source[j] !== "'"; j++) {
        if (source[j] === '\\' && (source[j + 1] === "'" || source[j + 1] === '\\')) j += 1;
        value += source[j];
      }
      if (j >= source.length) throw invalid('Unterminated raw string', start);
      tokens.push({ type: 'literal', start, value });
      i = j + 1;
      continue;
    }
    if (char === '`') {
      let j = i + 1;
      let text = '';
      for (; j < source.length && source[j] !== '`'; j++) {
        if (source[j] === '\\' && source[j + 1] === '`') j += 1;
        text += source[j];
      }
      if (j >= source.length) throw invalid('Unterminated JSON literal', start);
      let value: unknown;
      try {
        // Bounded by the expression length; `JSON.parse` keeps `__proto__` as an own data property.
        value = JSON.parse(text);
      } catch {
        throw invalid('Invalid JSON literal', start);
      }
      tokens.push({ type: 'literal', start, value });
      i = j + 1;
      continue;
    }
    if (char === '=') throw invalid('Use == to compare', start);
    throw invalid(`Unexpected character ${JSON.stringify(char)}`, start);
  }
  tokens.push({ type: 'eof', start: source.length });
  return tokens;
}

export type JmesNode =
  | { type: 'identity' }
  | { type: 'current' }
  | { type: 'field'; name: string }
  | { type: 'literal'; value: unknown }
  | { type: 'subexpression' | 'pipe' | 'or' | 'and' | 'index_expression'; left: JmesNode; right: JmesNode }
  | { type: 'index'; index: number }
  | { type: 'slice'; start: number | null; end: number | null; step: number | null }
  | { type: 'projection' | 'value_projection'; left: JmesNode; right: JmesNode }
  | { type: 'filter_projection'; left: JmesNode; right: JmesNode; condition: JmesNode }
  | { type: 'flatten'; child: JmesNode }
  | { type: 'not'; child: JmesNode }
  | { type: 'comparator'; op: Comparator; left: JmesNode; right: JmesNode }
  | { type: 'multiselect_list'; children: JmesNode[] }
  | { type: 'multiselect_hash'; pairs: Array<{ key: string; value: JmesNode }> }
  | { type: 'expref'; child: JmesNode; start: number }
  | { type: 'function'; name: string; args: JmesNode[]; start: number };

type Comparator = 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';

const BINDING: Partial<Record<TokenType, number>> = {
  pipe: 1,
  or: 2,
  and: 3,
  eq: 5,
  ne: 5,
  lt: 5,
  lte: 5,
  gt: 5,
  gte: 5,
  flatten: 9,
  star: 20,
  filter: 21,
  dot: 40,
  not: 45,
  lbrace: 50,
  lbracket: 55,
  lparen: 60,
};
const bindingPower = (type: TokenType): number => BINDING[type] ?? 0;
const PROJECTION_STOP = 10;
const FUNCTIONS: ReadonlySet<string> = new Set(['length', 'keys', 'contains', 'starts_with', 'to_string', 'sort_by']);
const IDENTITY: JmesNode = { type: 'identity' };

class Parser {
  private index = 0;
  private nodes = 0;
  private depth = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly limits: ProjectionLimits,
  ) {}

  parse(): JmesNode {
    const ast = this.expression(0);
    const next = this.peek();
    if (next.type !== 'eof') throw invalid('Unexpected token', next.start);
    return ast;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.index + offset, this.tokens.length - 1)] as Token;
  }

  private advance(): Token {
    const token = this.peek();
    if (this.index < this.tokens.length - 1) this.index += 1;
    return token;
  }

  private match(type: TokenType): Token {
    const token = this.peek();
    if (token.type !== type) throw invalid(`Expected ${type}, found ${token.type}`, token.start);
    return this.advance();
  }

  private make<T extends JmesNode>(node: T): T {
    this.nodes += 1;
    if (this.nodes > this.limits.maxExpressionNodes) {
      throw tooComplex('expression_nodes', `The expression has more than ${this.limits.maxExpressionNodes} parts`);
    }
    return node;
  }

  private expression(rbp: number): JmesNode {
    this.depth += 1;
    if (this.depth > this.limits.maxNesting) {
      throw tooComplex('nesting', `The expression nests deeper than ${this.limits.maxNesting}`);
    }
    let left = this.nud(this.advance());
    while (rbp < bindingPower(this.peek().type)) left = this.led(this.advance(), left);
    this.depth -= 1;
    return left;
  }

  private nud(token: Token): JmesNode {
    switch (token.type) {
      case 'literal':
        return this.make({ type: 'literal', value: token.value });
      case 'identifier':
        return this.make({ type: 'field', name: token.value as string });
      case 'quoted':
        if (this.peek().type === 'lparen') throw invalid('A function name cannot be quoted', token.start);
        return this.make({ type: 'field', name: token.value as string });
      case 'not':
        return this.make({ type: 'not', child: this.expression(bindingPower('not')) });
      case 'star': {
        const right = this.peek().type === 'rbracket' ? IDENTITY : this.projectionRhs(bindingPower('star'));
        return this.make({ type: 'value_projection', left: IDENTITY, right });
      }
      case 'filter':
        return this.led(token, IDENTITY);
      case 'lbrace':
        return this.multiselectHash();
      case 'flatten': {
        const left = this.make({ type: 'flatten', child: IDENTITY });
        return this.make({ type: 'projection', left, right: this.projectionRhs(bindingPower('flatten')) });
      }
      case 'lbracket': {
        const next = this.peek();
        if (next.type === 'number' || next.type === 'colon')
          return this.projectIfSlice(IDENTITY, this.indexExpression());
        if (next.type === 'star' && this.peek(1).type === 'rbracket') {
          this.advance();
          this.advance();
          return this.make({ type: 'projection', left: IDENTITY, right: this.projectionRhs(bindingPower('star')) });
        }
        return this.multiselectList();
      }
      case 'current':
        return this.make({ type: 'current' });
      case 'expref':
        return this.make({ type: 'expref', child: this.expression(bindingPower('expref')), start: token.start });
      case 'lparen': {
        const inner = this.expression(0);
        this.match('rparen');
        return inner;
      }
      default:
        throw invalid(`Unexpected ${token.type}`, token.start);
    }
  }

  private led(token: Token, left: JmesNode): JmesNode {
    switch (token.type) {
      case 'dot': {
        const rbp = bindingPower('dot');
        if (this.peek().type !== 'star') return this.make({ type: 'subexpression', left, right: this.dotRhs(rbp) });
        this.advance();
        return this.make({ type: 'value_projection', left, right: this.projectionRhs(rbp) });
      }
      case 'pipe':
        return this.make({ type: 'pipe', left, right: this.expression(bindingPower('pipe')) });
      case 'or':
        return this.make({ type: 'or', left, right: this.expression(bindingPower('or')) });
      case 'and':
        return this.make({ type: 'and', left, right: this.expression(bindingPower('and')) });
      case 'lparen': {
        if (left.type !== 'field') throw invalid('Only a name can be called as a function', token.start);
        if (!FUNCTIONS.has(left.name)) throw invalid(`Unknown function ${left.name}()`, token.start);
        const args: JmesNode[] = [];
        while (this.peek().type !== 'rparen') {
          args.push(this.expression(0));
          if (this.peek().type === 'comma') this.match('comma');
          else if (this.peek().type !== 'rparen') throw invalid('Expected , or )', this.peek().start);
        }
        this.match('rparen');
        return this.make({ type: 'function', name: left.name, args, start: token.start });
      }
      case 'filter': {
        const condition = this.expression(0);
        this.match('rbracket');
        const right = this.peek().type === 'flatten' ? IDENTITY : this.projectionRhs(bindingPower('filter'));
        return this.make({ type: 'filter_projection', left, right, condition });
      }
      case 'flatten': {
        const flattened = this.make({ type: 'flatten', child: left });
        return this.make({ type: 'projection', left: flattened, right: this.projectionRhs(bindingPower('flatten')) });
      }
      case 'eq':
      case 'ne':
      case 'lt':
      case 'lte':
      case 'gt':
      case 'gte':
        return this.make({
          type: 'comparator',
          op: token.type,
          left,
          right: this.expression(bindingPower(token.type)),
        });
      case 'lbracket': {
        const next = this.peek();
        if (next.type === 'number' || next.type === 'colon') return this.projectIfSlice(left, this.indexExpression());
        this.match('star');
        this.match('rbracket');
        return this.make({ type: 'projection', left, right: this.projectionRhs(bindingPower('star')) });
      }
      default:
        throw invalid(`Unexpected ${token.type}`, token.start);
    }
  }

  private indexExpression(): JmesNode {
    if (this.peek().type === 'colon' || this.peek(1).type === 'colon') return this.sliceExpression();
    const index = this.match('number').value as number;
    this.match('rbracket');
    return this.make({ type: 'index', index });
  }

  private sliceExpression(): JmesNode {
    const parts: [number | null, number | null, number | null] = [null, null, null];
    let position = 0;
    while (this.peek().type !== 'rbracket' && position < 3) {
      const token = this.peek();
      if (token.type === 'colon') {
        position += 1;
        this.advance();
      } else if (token.type === 'number') {
        parts[position] = token.value as number;
        this.advance();
      } else throw invalid('Expected a number or : in a slice', token.start);
    }
    const close = this.match('rbracket');
    if (parts[2] === 0) throw invalid('A slice step cannot be 0', close.start);
    return this.make({ type: 'slice', start: parts[0], end: parts[1], step: parts[2] });
  }

  private projectIfSlice(left: JmesNode, right: JmesNode): JmesNode {
    const indexed = this.make({ type: 'index_expression', left, right });
    if (right.type !== 'slice') return indexed;
    return this.make({ type: 'projection', left: indexed, right: this.projectionRhs(bindingPower('star')) });
  }

  private dotRhs(rbp: number): JmesNode {
    const next = this.peek();
    if (next.type === 'identifier' || next.type === 'quoted' || next.type === 'star') return this.expression(rbp);
    if (next.type === 'lbracket') {
      this.advance();
      return this.multiselectList();
    }
    if (next.type === 'lbrace') {
      this.advance();
      return this.multiselectHash();
    }
    throw invalid('Expected a name, [ or { after .', next.start);
  }

  private projectionRhs(rbp: number): JmesNode {
    const next = this.peek();
    if (bindingPower(next.type) < PROJECTION_STOP) return IDENTITY;
    if (next.type === 'lbracket' || next.type === 'filter') return this.expression(rbp);
    if (next.type === 'dot') {
      this.advance();
      return this.dotRhs(rbp);
    }
    throw invalid('Unexpected token after a projection', next.start);
  }

  private multiselectList(): JmesNode {
    const children: JmesNode[] = [];
    while (this.peek().type !== 'rbracket') {
      children.push(this.expression(0));
      if (this.peek().type === 'comma') {
        this.match('comma');
        if (this.peek().type === 'rbracket') throw invalid('Trailing comma', this.peek().start);
      } else if (this.peek().type !== 'rbracket') throw invalid('Expected , or ]', this.peek().start);
    }
    if (children.length === 0) throw invalid('A multiselect list needs an expression', this.peek().start);
    this.match('rbracket');
    return this.make({ type: 'multiselect_list', children });
  }

  private multiselectHash(): JmesNode {
    const pairs: Array<{ key: string; value: JmesNode }> = [];
    for (;;) {
      const key = this.advance();
      if (key.type !== 'identifier' && key.type !== 'quoted') throw invalid('Expected a key name', key.start);
      this.match('colon');
      pairs.push({ key: key.value as string, value: this.expression(0) });
      if (this.peek().type === 'comma') this.match('comma');
      else {
        this.match('rbrace');
        break;
      }
    }
    return this.make({ type: 'multiselect_hash', pairs });
  }
}

export function parseJmesPath(source: string, limits: ProjectionLimits): JmesNode {
  return new Parser(lex(source), limits).parse();
}

/** JMESPath truthiness: `false`, `null`, `""`, `[]` and `{}` are false. */
function truthy(value: unknown): boolean {
  if (value === null || value === false || value === '' || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) {
    for (const key in value) if (Object.hasOwn(value, key)) return true;
    return false;
  }
  return true;
}

type JmesType = 'number' | 'string' | 'boolean' | 'array' | 'object' | 'null' | 'expref';
const EXPREF = Symbol('expref');
interface ExprefValue {
  [EXPREF]: true;
  node: JmesNode;
}

function typeOf(value: unknown): JmesType {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object' && EXPREF in (value as object)) return 'expref';
  if (typeof value === 'object') return 'object';
  return typeof value as JmesType;
}

class Interpreter {
  constructor(private readonly budget: Budget) {}

  visit(node: JmesNode, value: unknown): unknown {
    this.budget.charge();
    switch (node.type) {
      case 'identity':
      case 'current':
        return value;
      case 'field': {
        const member = ownMember(value, node.name);
        return member.found ? member.value : null;
      }
      case 'literal':
        return node.value;
      case 'subexpression':
      case 'index_expression': {
        const left = this.visit(node.left, value);
        return left === null ? null : this.visit(node.right, left);
      }
      case 'pipe':
        return this.visit(node.right, this.visit(node.left, value));
      case 'index': {
        if (!Array.isArray(value)) return null;
        const index = node.index < 0 ? value.length + node.index : node.index;
        return index >= 0 && index < value.length ? value[index] : null;
      }
      case 'slice': {
        if (!Array.isArray(value)) return null;
        return sliceIndices(value.length, node.start, node.end, node.step, this.budget).map((i) => value[i]);
      }
      case 'projection': {
        const base = this.visit(node.left, value);
        return Array.isArray(base) ? this.project(base, node.right) : null;
      }
      case 'value_projection': {
        const base = this.visit(node.left, value);
        return isObject(base) ? this.project(objectValues(base, this.budget), node.right) : null;
      }
      case 'filter_projection': {
        const base = this.visit(node.left, value);
        if (!Array.isArray(base)) return null;
        const kept: unknown[] = [];
        for (const item of base) {
          if (!truthy(this.visit(node.condition, item))) continue;
          const result = this.visit(node.right, item);
          this.budget.charge();
          if (result !== null) kept.push(result);
        }
        return kept;
      }
      case 'flatten': {
        const base = this.visit(node.child, value);
        if (!Array.isArray(base)) return null;
        const merged: unknown[] = [];
        for (const item of base) {
          if (Array.isArray(item)) {
            this.budget.charge(item.length);
            for (const inner of item) merged.push(inner);
          } else {
            this.budget.charge();
            merged.push(item);
          }
        }
        return merged;
      }
      case 'or': {
        const left = this.visit(node.left, value);
        return truthy(left) ? left : this.visit(node.right, value);
      }
      case 'and': {
        const left = this.visit(node.left, value);
        return truthy(left) ? this.visit(node.right, value) : left;
      }
      case 'not':
        return !truthy(this.visit(node.child, value));
      case 'comparator':
        return this.compare(node.op, this.visit(node.left, value), this.visit(node.right, value));
      case 'multiselect_list':
        if (value === null) return null;
        return node.children.map((child) => this.visit(child, value));
      case 'multiselect_hash':
        if (value === null) return null;
        return newObject(node.pairs.map(({ key, value: child }) => [key, this.visit(child, value)] as const));
      case 'expref':
        // An expression reference is a value only as a function argument, never in a result.
        throw invalid('& is allowed only as a function argument', node.start);
      case 'function':
        return this.call(node, value);
    }
  }

  private project(items: readonly unknown[], right: JmesNode): unknown[] {
    const collected: unknown[] = [];
    for (const item of items) {
      const result = this.visit(right, item);
      this.budget.charge();
      if (result !== null) collected.push(result);
    }
    return collected;
  }

  private compare(op: Comparator, left: unknown, right: unknown): unknown {
    if (op === 'eq') return deepEqual(left, right, this.budget);
    if (op === 'ne') return !deepEqual(left, right, this.budget);
    if (typeof left !== 'number' || typeof right !== 'number') return null;
    if (op === 'lt') return left < right;
    if (op === 'lte') return left <= right;
    if (op === 'gt') return left > right;
    return left >= right;
  }

  private call(node: Extract<JmesNode, { type: 'function' }>, current: unknown): unknown {
    const args = node.args.map((arg): unknown =>
      arg.type === 'expref' ? ({ [EXPREF]: true, node: arg.child } satisfies ExprefValue) : this.visit(arg, current),
    );
    const fail = (message: string) => invalid(`${node.name}(): ${message}`, node.start);
    const arity = (count: number) => {
      if (args.length !== count) throw fail(`expects ${count} argument${count === 1 ? '' : 's'}`);
    };
    const expect = (index: number, ...types: JmesType[]) => {
      const actual = typeOf(args[index]);
      if (!types.includes(actual)) throw fail(`argument ${index + 1} must be ${types.join(' or ')}, not ${actual}`);
    };
    switch (node.name) {
      case 'length': {
        arity(1);
        expect(0, 'string', 'array', 'object');
        const [subject] = args;
        if (typeof subject === 'string') {
          this.budget.charge(Math.ceil(subject.length / 64));
          let points = 0;
          for (let i = 0; i < subject.length; i++) {
            const code = subject.charCodeAt(i);
            if (code < 0xdc00 || code > 0xdfff || i === 0) points += 1;
            else {
              const high = subject.charCodeAt(i - 1);
              if (high < 0xd800 || high > 0xdbff) points += 1;
            }
          }
          return points;
        }
        if (Array.isArray(subject)) return subject.length;
        return Object.keys(subject as object).length;
      }
      case 'keys': {
        arity(1);
        expect(0, 'object');
        const keys = Object.keys(args[0] as object);
        this.budget.charge(keys.length);
        return keys;
      }
      case 'contains': {
        arity(2);
        expect(0, 'array', 'string');
        const [subject, search] = args;
        if (typeof subject === 'string') {
          this.budget.charge(Math.ceil(subject.length / 64));
          return typeof search === 'string' && subject.includes(search);
        }
        return (subject as unknown[]).some((item) => deepEqual(item, search, this.budget));
      }
      case 'starts_with': {
        arity(2);
        expect(0, 'string');
        expect(1, 'string');
        return (args[0] as string).startsWith(args[1] as string);
      }
      case 'to_string': {
        arity(1);
        expect(0, 'number', 'string', 'boolean', 'array', 'object', 'null');
        const [subject] = args;
        if (typeof subject === 'string') return subject;
        // Measured (and charged) before serializing, so an expanded or deep value is refused first.
        measureOutput(subject, this.budget);
        return JSON.stringify(subject);
      }
      case 'sort_by': {
        arity(2);
        expect(0, 'array');
        expect(1, 'expref');
        const items = args[0] as unknown[];
        const { node: keyNode } = args[1] as ExprefValue;
        const keyed = items.map((item, position) => ({ item, position, key: this.visit(keyNode, item) }));
        const kind = keyed.length > 0 ? typeOf(keyed[0]?.key) : 'number';
        if (kind !== 'number' && kind !== 'string') throw fail('the key must be a number or a string');
        for (const entry of keyed) {
          if (typeOf(entry.key) !== kind) throw fail('every key must have the same type');
        }
        this.budget.charge(Math.ceil(keyed.length * Math.log2(keyed.length + 1)));
        keyed.sort((a, b) => {
          const x = a.key as number | string;
          const y = b.key as number | string;
          return x < y ? -1 : x > y ? 1 : a.position - b.position;
        });
        return keyed.map((entry) => entry.item);
      }
      default:
        throw fail('unknown function');
    }
  }
}

export function evaluateJmesPath(ast: JmesNode, input: unknown, budget: Budget): unknown {
  return new Interpreter(budget).visit(ast, input);
}
