import {
  type Budget,
  deepEqual,
  invalid,
  isObject,
  objectValues,
  type ProjectionLimits,
  readQuoted,
  safeInteger,
  sliceIndices,
  tooComplex,
} from './projection-core.js';

/**
 * A JSONPath subset (RFC 9535 semantics): `$`, `.name`, `['name']`, `[n]`, `[-n]`, `[*]`, `.*`,
 * `..name` / `..*` / `..[selector]` recursive descent, `[start:end:step]` slices, and filters
 * `[?(@.a == 1 && @.b != 'x' || !@.c)]` over relative singular paths with `==`, `!=`, `<`, `<=`,
 * `>`, `>=`, `&&`, `||`, `!`, parentheses and existence tests. Nothing is evaluated as script.
 * The result is the node list as an array of values, in document order.
 */

type Selector =
  | { kind: 'name'; name: string }
  | { kind: 'index'; index: number }
  | { kind: 'wildcard' }
  | { kind: 'slice'; start: number | null; end: number | null; step: number | null }
  | { kind: 'filter'; test: FilterExpr };

interface Segment {
  descendant: boolean;
  selector: Selector;
}

/** One step of a relative singular path: a member name or an array index. */
type PathStep = { kind: 'name'; name: string } | { kind: 'index'; index: number };
type Operand = { kind: 'literal'; value: unknown } | { kind: 'path'; steps: PathStep[] };
type Comparator = '==' | '!=' | '<' | '<=' | '>' | '>=';
type FilterExpr =
  | { kind: 'or' | 'and'; left: FilterExpr; right: FilterExpr }
  | { kind: 'not'; operand: FilterExpr }
  | { kind: 'exists'; steps: PathStep[] }
  | { kind: 'compare'; op: Comparator; left: Operand; right: Operand };

export interface JsonPathAst {
  segments: Segment[];
}

const NAME_START = /[A-Za-z_\u0080-\uffff]/;
const NAME_CHAR = /[A-Za-z0-9_\u0080-\uffff]/;
const INTEGER = /-?\d+/y;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

class Parser {
  private i = 0;
  private nodes = 0;
  private nesting = 0;
  constructor(
    private readonly source: string,
    private readonly limits: ProjectionLimits,
  ) {}

  parse(): JsonPathAst {
    if (this.source[0] !== '$') throw invalid('A JSONPath expression starts with $', 0);
    this.i = 1;
    const segments: Segment[] = [];
    while (this.i < this.source.length) segments.push(this.segment());
    return { segments };
  }

  private node(): void {
    this.nodes += 1;
    if (this.nodes > this.limits.maxExpressionNodes) {
      throw tooComplex('expression_nodes', `The expression has more than ${this.limits.maxExpressionNodes} parts`);
    }
  }

  private enter(): void {
    this.nesting += 1;
    if (this.nesting > this.limits.maxNesting) {
      throw tooComplex('nesting', `The expression nests deeper than ${this.limits.maxNesting}`);
    }
  }

  private peek(offset = 0): string | undefined {
    return this.source[this.i + offset];
  }

  private skipSpace(): void {
    while (this.peek() === ' ' || this.peek() === '\t' || this.peek() === '\n' || this.peek() === '\r') this.i += 1;
  }

  private expect(text: string): void {
    if (!this.source.startsWith(text, this.i)) throw invalid(`Expected ${text}`, this.i);
    this.i += text.length;
  }

  private segment(): Segment {
    this.node();
    const char = this.peek();
    if (char === '.' && this.peek(1) === '.') {
      this.i += 2;
      if (this.peek() === '[') return { descendant: true, selector: this.bracket() };
      return { descendant: true, selector: this.shorthand() };
    }
    if (char === '.') {
      this.i += 1;
      return { descendant: false, selector: this.shorthand() };
    }
    if (char === '[') return { descendant: false, selector: this.bracket() };
    throw invalid('Expected ., .. or [', this.i);
  }

  /** `*` or a member name after `.` or `..`. */
  private shorthand(): Selector {
    if (this.peek() === '*') {
      this.i += 1;
      return { kind: 'wildcard' };
    }
    return { kind: 'name', name: this.memberName() };
  }

  private memberName(): string {
    const start = this.i;
    if (!NAME_START.test(this.peek() ?? '')) throw invalid('Expected a member name', this.i);
    while (this.i < this.source.length && NAME_CHAR.test(this.peek() as string)) this.i += 1;
    return this.source.slice(start, this.i);
  }

  private sticky(pattern: RegExp): string | null {
    pattern.lastIndex = this.i;
    const match = pattern.exec(this.source);
    if (!match) return null;
    this.i += match[0].length;
    return match[0];
  }

  private integer(): number | null {
    const start = this.i;
    const text = this.sticky(INTEGER);
    return text === null ? null : safeInteger(text, start);
  }

  private bracket(): Selector {
    this.enter();
    this.expect('[');
    this.skipSpace();
    let selector: Selector;
    const char = this.peek();
    if (char === '*') {
      this.i += 1;
      selector = { kind: 'wildcard' };
    } else if (char === "'" || char === '"') {
      const { value, end } = readQuoted(this.source, this.i, char);
      this.i = end;
      selector = { kind: 'name', name: value };
    } else if (char === '?') {
      this.i += 1;
      this.skipSpace();
      selector = { kind: 'filter', test: this.orExpr() };
    } else {
      selector = this.indexOrSlice();
    }
    this.skipSpace();
    this.expect(']');
    this.nesting -= 1;
    return selector;
  }

  private indexOrSlice(): Selector {
    const start = this.i;
    const first = this.integer();
    this.skipSpace();
    if (this.peek() !== ':') {
      if (first === null) throw invalid('Expected a name, index, slice, * or filter', start);
      return { kind: 'index', index: first };
    }
    this.i += 1;
    this.skipSpace();
    const end = this.integer();
    this.skipSpace();
    let step: number | null = null;
    if (this.peek() === ':') {
      this.i += 1;
      this.skipSpace();
      step = this.integer();
    }
    return { kind: 'slice', start: first, end, step };
  }

  private orExpr(): FilterExpr {
    let left = this.andExpr();
    for (;;) {
      this.skipSpace();
      if (!this.source.startsWith('||', this.i)) return left;
      this.i += 2;
      this.node();
      left = { kind: 'or', left, right: this.andExpr() };
    }
  }

  private andExpr(): FilterExpr {
    let left = this.unary();
    for (;;) {
      this.skipSpace();
      if (!this.source.startsWith('&&', this.i)) return left;
      this.i += 2;
      this.node();
      left = { kind: 'and', left, right: this.unary() };
    }
  }

  private unary(): FilterExpr {
    this.skipSpace();
    this.node();
    if (this.peek() === '!' && this.peek(1) !== '=') {
      this.i += 1;
      this.enter();
      const operand = this.unary();
      this.nesting -= 1;
      return { kind: 'not', operand };
    }
    if (this.peek() === '(') {
      this.i += 1;
      this.enter();
      const inner = this.orExpr();
      this.skipSpace();
      this.expect(')');
      this.nesting -= 1;
      return inner;
    }
    const start = this.i;
    const left = this.operand();
    this.skipSpace();
    const op = this.comparator();
    if (op === null) {
      if (left.kind !== 'path') throw invalid('A literal alone is not a test; compare it with ==, != or <', start);
      return { kind: 'exists', steps: left.steps };
    }
    this.skipSpace();
    return { kind: 'compare', op, left, right: this.operand() };
  }

  private comparator(): Comparator | null {
    for (const op of ['==', '!=', '<=', '>=', '<', '>'] as const) {
      if (this.source.startsWith(op, this.i)) {
        this.i += op.length;
        return op;
      }
    }
    return null;
  }

  private operand(): Operand {
    const char = this.peek();
    const start = this.i;
    if (char === '@') {
      this.i += 1;
      return { kind: 'path', steps: this.relativePath() };
    }
    if (char === "'" || char === '"') {
      const { value, end } = readQuoted(this.source, this.i, char);
      this.i = end;
      return { kind: 'literal', value };
    }
    for (const [word, value] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const) {
      if (this.source.startsWith(word, this.i) && !NAME_CHAR.test(this.peek(word.length) ?? '')) {
        this.i += word.length;
        return { kind: 'literal', value };
      }
    }
    const number = this.sticky(NUMBER);
    if (number !== null) {
      const value = Number(number);
      if (!Number.isFinite(value)) throw invalid('Number out of range', start);
      return { kind: 'literal', value };
    }
    throw invalid('Expected @, a string, a number, true, false or null', start);
  }

  /** `.name`, `['name']` and `[n]` steps after `@`. */
  private relativePath(): PathStep[] {
    const steps: PathStep[] = [];
    for (;;) {
      const char = this.peek();
      if (char === '.' && this.peek(1) !== '.') {
        this.i += 1;
        this.node();
        steps.push({ kind: 'name', name: this.memberName() });
      } else if (char === '[') {
        this.i += 1;
        this.skipSpace();
        this.node();
        const quote = this.peek();
        if (quote === "'" || quote === '"') {
          const { value, end } = readQuoted(this.source, this.i, quote);
          this.i = end;
          steps.push({ kind: 'name', name: value });
        } else {
          const start = this.i;
          const index = this.integer();
          if (index === null) throw invalid('Filter paths take only names and indices', start);
          steps.push({ kind: 'index', index });
        }
        this.skipSpace();
        this.expect(']');
      } else return steps;
    }
  }
}

export function parseJsonPath(source: string, limits: ProjectionLimits): JsonPathAst {
  return new Parser(source, limits).parse();
}

/** Missing, as distinct from JSON `null`. */
const NOTHING = Symbol('nothing');

function child(value: unknown, step: PathStep): unknown {
  if (step.kind === 'name') return isObject(value) && Object.hasOwn(value, step.name) ? value[step.name] : NOTHING;
  if (!Array.isArray(value)) return NOTHING;
  const index = step.index < 0 ? value.length + step.index : step.index;
  return index >= 0 && index < value.length ? value[index] : NOTHING;
}

function resolve(steps: readonly PathStep[], current: unknown, budget: Budget): unknown {
  let value = current;
  for (const step of steps) {
    budget.charge();
    value = child(value, step);
    if (value === NOTHING) return NOTHING;
  }
  return value;
}

function compare(op: Comparator, left: unknown, right: unknown, budget: Budget): boolean {
  if (op === '!=') return !compare('==', left, right, budget);
  if (op === '==') {
    if (left === NOTHING || right === NOTHING) return left === right;
    return deepEqual(left, right, budget);
  }
  const ordered =
    (typeof left === 'number' && typeof right === 'number') || (typeof left === 'string' && typeof right === 'string');
  if (op === '<=' || op === '>=') {
    return compare(op === '<=' ? '<' : '>', left, right, budget) || compare('==', left, right, budget);
  }
  if (!ordered) return false;
  const [a, b] = [left as number | string, right as number | string];
  return op === '<' ? a < b : a > b;
}

function test(expr: FilterExpr, current: unknown, budget: Budget): boolean {
  budget.charge();
  switch (expr.kind) {
    case 'or':
      return test(expr.left, current, budget) || test(expr.right, current, budget);
    case 'and':
      return test(expr.left, current, budget) && test(expr.right, current, budget);
    case 'not':
      return !test(expr.operand, current, budget);
    case 'exists':
      return resolve(expr.steps, current, budget) !== NOTHING;
    case 'compare': {
      const value = (operand: Operand) =>
        operand.kind === 'literal' ? operand.value : resolve(operand.steps, current, budget);
      return compare(expr.op, value(expr.left), value(expr.right), budget);
    }
  }
}

/** Apply one selector to one node, appending what it selects. */
function select(selector: Selector, node: unknown, out: unknown[], budget: Budget): void {
  switch (selector.kind) {
    case 'name':
      if (isObject(node) && Object.hasOwn(node, selector.name)) out.push(node[selector.name]);
      return;
    case 'index': {
      if (!Array.isArray(node)) return;
      const index = selector.index < 0 ? node.length + selector.index : selector.index;
      if (index >= 0 && index < node.length) out.push(node[index]);
      return;
    }
    case 'wildcard':
      if (Array.isArray(node)) {
        budget.charge(node.length);
        for (const item of node) out.push(item);
      } else if (isObject(node)) for (const item of objectValues(node, budget)) out.push(item);
      return;
    case 'slice':
      if (!Array.isArray(node)) return;
      for (const i of sliceIndices(node.length, selector.start, selector.end, selector.step, budget)) out.push(node[i]);
      return;
    case 'filter': {
      const children = Array.isArray(node) ? node : isObject(node) ? objectValues(node, budget) : [];
      for (const item of children) if (test(selector.test, item, budget)) out.push(item);
      return;
    }
  }
}

/** The node and its descendants in document order (pre-order), walked iteratively under the budget. */
function descendantsOrSelf(node: unknown, budget: Budget, visit: (value: unknown) => void): void {
  const stack: Array<[unknown, number]> = [[node, 0]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop() as [unknown, number];
    budget.charge();
    budget.checkDepth(depth);
    visit(current);
    const children = Array.isArray(current) ? current : isObject(current) ? objectValues(current, budget) : null;
    if (children) for (let i = children.length - 1; i >= 0; i--) stack.push([children[i], depth + 1]);
  }
}

export function evaluateJsonPath(ast: JsonPathAst, input: unknown, budget: Budget): unknown[] {
  let nodes: unknown[] = [input];
  for (const segment of ast.segments) {
    const next: unknown[] = [];
    for (const node of nodes) {
      budget.charge();
      if (segment.descendant) descendantsOrSelf(node, budget, (value) => select(segment.selector, value, next, budget));
      else select(segment.selector, node, next, budget);
    }
    budget.charge(next.length);
    nodes = next;
  }
  return nodes;
}
