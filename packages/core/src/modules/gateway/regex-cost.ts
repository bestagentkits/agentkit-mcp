/**
 * An upper bound on the backtracking work of one regular-expression match, so the argument validator
 * can charge a `pattern` or `patternProperties` match to its work budget before running it.
 *
 * V8's engine backtracks. With the `u` flag and no `m` flag, a match of a string of length n costs
 * at most about `factor * n^exponent` steps, where:
 *
 * - each unbounded quantifier (`*`, `+`, `{n,}`, or a bounded one with a wide range) in a chain of
 *   quantifiers that can hand characters to each other adds 1 to the exponent; a mandatory element
 *   whose characters the chain cannot match ends the chain, so `^[^@]+@[^@]+$` stays linear while
 *   `^a*a*b` and `.*x.*y` do not;
 * - a pattern not anchored by a leading `^` in every top-level alternative is tried at every start
 *   position, which adds 1 more;
 * - a narrow variable quantifier (`?`, `{1,3}`) in a chain multiplies the factor by its range;
 * - an unbounded group whose alternatives or optional parts can match the same text (`(a|a)*`,
 *   `(a?a)+`) can backtrack exponentially and is costed as `2^n`.
 *
 * Trailing optional elements, and a trailing unbounded quantifier that needs only one character,
 * never cause backtracking (the match succeeds as soon as the rest matches), so they are ignored:
 * `\d+` and `[a-z]+` are linear even unanchored. A pattern that cannot be parsed here is costed as
 * if every unbounded quantifier in it formed one chain.
 *
 * The analysis is deliberately conservative (it may overestimate, never knowingly underestimate);
 * patterns with nested unbounded quantifiers never reach it, because the validator refuses them.
 */
export interface RegexCost {
  /** Polynomial degree of the work in the matched length; `Infinity` for exponential backtracking. */
  exponent: number;
  /** Constant multiplier from narrow variable quantifiers in a chain. */
  factor: number;
}

/** Variable quantifiers wider than this are treated as unbounded. */
const NARROW_RANGE = 16;
/** Factors are capped here; a larger one is already far beyond any budget at a useful length. */
const MAX_FACTOR = 1e9;

/**
 * Sample code points standing for character classes: all of ASCII plus a few representatives of
 * Latin-1, other scripts, separators and astral characters. Two sets overlap when they share a
 * sample; sets built from ranges and negations are conservative over these samples.
 */
const SAMPLES: readonly number[] = [
  ...Array.from({ length: 128 }, (_, i) => i),
  0xa0,
  0xe9,
  0x2028,
  0x2029,
  0x4e2d,
  0xfeff,
  0x1f600,
];
type CharSet = readonly boolean[];

const setOf = (test: (code: number) => boolean): CharSet => SAMPLES.map(test);
const NONE: CharSet = setOf(() => false);
const ANY: CharSet = setOf(() => true);
const LINE_TERMINATORS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);
const DOT: CharSet = setOf((code) => !LINE_TERMINATORS.has(code));
const DIGIT: CharSet = setOf((code) => code >= 0x30 && code <= 0x39);
const WORD: CharSet = setOf((code) => /\w/u.test(String.fromCodePoint(code)));
const SPACE: CharSet = setOf((code) => /\s/u.test(String.fromCodePoint(code)));
const union = (a: CharSet, b: CharSet): CharSet => a.map((value, i) => value || (b[i] as boolean));
const negate = (a: CharSet): CharSet => a.map((value) => !value);
const overlaps = (a: CharSet, b: CharSet): boolean => a.some((value, i) => value && b[i]);
const single = (code: number): CharSet => setOf((sample) => sample === code);
/** A code point outside the samples still overlaps anything that matches "other" characters. */
const literal = (code: number): CharSet => (SAMPLES.includes(code) ? single(code) : setOf((s) => s > 0x7f));

type Atom =
  | { kind: 'set'; set: CharSet; code?: number }
  | { kind: 'group'; alternatives: Element[][]; lookaround: boolean }
  | { kind: 'start' }
  | { kind: 'assert' }
  | { kind: 'backref' };
interface Element {
  atom: Atom;
  min: number;
  max: number;
}

class ParseFailure extends Error {}

/** A recursive-descent reader for the `u`-flag regex syntax the validator already compiled. */
class Parser {
  private i = 0;
  constructor(private readonly source: string) {}

  parse(): Element[][] {
    const alternatives = this.alternatives();
    if (this.i !== this.source.length) throw new ParseFailure();
    return alternatives;
  }

  private peek(offset = 0): string | undefined {
    return this.source[this.i + offset];
  }

  private alternatives(): Element[][] {
    const result: Element[][] = [this.sequence()];
    while (this.peek() === '|') {
      this.i += 1;
      result.push(this.sequence());
    }
    return result;
  }

  private sequence(): Element[] {
    const elements: Element[] = [];
    while (this.i < this.source.length && this.peek() !== '|' && this.peek() !== ')') {
      const atom = this.atom();
      const [min, max] = this.quantifier();
      elements.push({ atom, min, max });
    }
    return elements;
  }

  private quantifier(): [number, number] {
    let range: [number, number] = [1, 1];
    const char = this.peek();
    if (char === '*') range = [0, Number.POSITIVE_INFINITY];
    else if (char === '+') range = [1, Number.POSITIVE_INFINITY];
    else if (char === '?') range = [0, 1];
    else if (char === '{') {
      const match = /^\{(\d+)(,(\d*))?\}/.exec(this.source.slice(this.i));
      if (!match) throw new ParseFailure();
      const min = Number(match[1]);
      const max = match[2] === undefined ? min : match[3] === '' ? Number.POSITIVE_INFINITY : Number(match[3]);
      this.i += match[0].length;
      if (this.peek() === '?') this.i += 1;
      return [min, max];
    } else return range;
    this.i += 1;
    if (this.peek() === '?') this.i += 1;
    return range;
  }

  private atom(): Atom {
    const char = this.peek();
    if (char === '(') return this.group();
    if (char === '[') return { kind: 'set', set: this.characterClass() };
    this.i += 1;
    if (char === '.') return { kind: 'set', set: DOT };
    if (char === '^') return { kind: 'start' };
    if (char === '$') return { kind: 'assert' };
    if (char === '\\') return this.escape(false);
    const code = this.source.codePointAt(this.i - 1) as number;
    if (code > 0xffff) this.i += 1;
    return { kind: 'set', set: literal(code) };
  }

  private group(): Atom {
    this.i += 1;
    let lookaround = false;
    if (this.peek() === '?') {
      const rest = this.source.slice(this.i, this.i + 3);
      if (rest.startsWith('?:')) this.i += 2;
      else if (rest.startsWith('?=') || rest.startsWith('?!')) {
        this.i += 2;
        lookaround = true;
      } else if (rest === '?<=' || rest === '?<!') {
        this.i += 3;
        lookaround = true;
      } else if (rest.startsWith('?<')) {
        const close = this.source.indexOf('>', this.i);
        if (close < 0) throw new ParseFailure();
        this.i = close + 1;
      } else throw new ParseFailure();
    }
    const alternatives = this.alternatives();
    if (this.peek() !== ')') throw new ParseFailure();
    this.i += 1;
    return { kind: 'group', alternatives, lookaround };
  }

  /** An escape after its backslash; `inClass` reads `\b` as backspace and refuses references. */
  private escape(inClass: boolean): Atom {
    const char = this.peek();
    if (char === undefined) throw new ParseFailure();
    this.i += 1;
    const set = (value: CharSet): Atom => ({ kind: 'set', set: value });
    const char1 = (code: number): Atom => ({ kind: 'set', set: literal(code), code });
    switch (char) {
      case 'd':
        return set(DIGIT);
      case 'D':
        return set(negate(DIGIT));
      case 'w':
        return set(WORD);
      case 'W':
        return set(negate(WORD));
      case 's':
        return set(SPACE);
      case 'S':
        return set(negate(SPACE));
      case 'b':
        return inClass ? char1(8) : { kind: 'assert' };
      case 'B':
        return { kind: 'assert' };
      case 'p':
      case 'P': {
        const close = this.source.indexOf('}', this.i);
        if (this.peek() !== '{' || close < 0) throw new ParseFailure();
        this.i = close + 1;
        return set(ANY);
      }
      case 'k': {
        const close = this.source.indexOf('>', this.i);
        if (close < 0) throw new ParseFailure();
        this.i = close + 1;
        return { kind: 'backref' };
      }
      case 'u': {
        const braced = /^\{([0-9a-fA-F]+)\}/.exec(this.source.slice(this.i));
        if (braced) {
          this.i += braced[0].length;
          return char1(Number.parseInt(braced[1] as string, 16));
        }
        const hex = /^[0-9a-fA-F]{4}/.exec(this.source.slice(this.i));
        if (!hex) throw new ParseFailure();
        this.i += 4;
        return char1(Number.parseInt(hex[0], 16));
      }
      case 'x': {
        const hex = /^[0-9a-fA-F]{2}/.exec(this.source.slice(this.i));
        if (!hex) throw new ParseFailure();
        this.i += 2;
        return char1(Number.parseInt(hex[0], 16));
      }
      case 'c':
        this.i += 1;
        return set(ANY);
      case 'n':
        return char1(0x0a);
      case 'r':
        return char1(0x0d);
      case 't':
        return char1(0x09);
      case 'v':
        return char1(0x0b);
      case 'f':
        return char1(0x0c);
      case '0':
        return char1(0);
      default:
        if (/[1-9]/.test(char)) {
          if (inClass) throw new ParseFailure();
          while (this.peek() !== undefined && /\d/.test(this.peek() as string)) this.i += 1;
          return { kind: 'backref' };
        }
        return char1(char.codePointAt(0) as number);
    }
  }

  private classMember(): { set: CharSet; code?: number } {
    if (this.peek() === '\\') {
      this.i += 1;
      const escaped = this.escape(true);
      if (escaped.kind !== 'set') throw new ParseFailure();
      return escaped.code === undefined ? { set: escaped.set } : { set: escaped.set, code: escaped.code };
    }
    const code = this.source.codePointAt(this.i) as number;
    this.i += code > 0xffff ? 2 : 1;
    return { set: literal(code), code };
  }

  private characterClass(): CharSet {
    this.i += 1;
    const negated = this.peek() === '^';
    if (negated) this.i += 1;
    let set = NONE;
    while (this.peek() !== ']') {
      if (this.peek() === undefined) throw new ParseFailure();
      const from = this.classMember();
      if (this.peek() === '-' && this.peek(1) !== ']' && this.peek(1) !== undefined) {
        this.i += 1;
        const to = this.classMember();
        if (from.code === undefined || to.code === undefined) throw new ParseFailure();
        const [lo, hi] = [from.code, to.code];
        set = union(
          set,
          setOf((code) => code >= lo && code <= hi),
        );
        // A range reaching past the samples' ASCII part can contain unsampled characters.
        if (hi > 0x7f) set = union(set, literal(0x110000));
      } else set = union(set, from.set);
    }
    this.i += 1;
    return negated ? negate(set) : set;
  }
}

/** Work profile of a sequence or a set of alternatives. */
interface Profile {
  /** Longest chain of unbounded quantifiers. */
  k: number;
  factor: number;
  exponential: boolean;
  /** Characters any part can match, and characters the first consumed character can be. */
  set: CharSet;
  first: CharSet;
  /**
   * Characters an open chain at the end can still take: the next repetition of an enclosing group
   * starting with one of them could be split from this one in more than one way.
   */
  tail: CharSet;
  /** Whether two alternatives can start with the same character. */
  ambiguous: boolean;
}

interface Chain {
  k: number;
  factor: number;
  set: CharSet;
}

const isWide = (element: Element): boolean => element.max - element.min > NARROW_RANGE;
const isOpen = (chain: Chain): boolean => chain.k > 0 || chain.factor > 1;

function profileAlternatives(alternatives: Element[][]): Profile {
  const profiles = alternatives.map(profileSequence);
  let ambiguous = profiles.some((p) => p.ambiguous);
  for (let a = 0; a < profiles.length; a++) {
    for (let b = a + 1; b < profiles.length; b++) {
      if (overlaps((profiles[a] as Profile).first, (profiles[b] as Profile).first)) ambiguous = true;
    }
  }
  return {
    k: Math.max(...profiles.map((p) => p.k)),
    factor: Math.max(...profiles.map((p) => p.factor)),
    exponential: profiles.some((p) => p.exponential),
    set: profiles.reduce((acc, p) => union(acc, p.set), NONE),
    first: profiles.reduce((acc, p) => union(acc, p.first), NONE),
    tail: profiles.reduce((acc, p) => union(acc, p.tail), NONE),
    ambiguous,
  };
}

function profileSequence(elements: Element[]): Profile {
  const best = { k: 0, factor: 1 };
  const chain: Chain = { k: 0, factor: 1, set: NONE };
  const totals = { exponential: false, set: NONE, first: NONE, ambiguous: false, firstDone: false };
  const record = (): void => {
    if (chain.k > best.k || (chain.k === best.k && chain.factor > best.factor)) {
      best.k = chain.k;
      best.factor = chain.factor;
    }
  };
  const reset = (): void => {
    chain.k = 0;
    chain.factor = 1;
    chain.set = NONE;
  };
  /** One element that can consume characters from `set` a variable number of times. */
  const extend = (set: CharSet, unbounded: boolean, range: number): void => {
    if (isOpen(chain) && overlaps(set, chain.set)) chain.set = union(chain.set, set);
    else {
      reset();
      chain.set = set;
    }
    if (unbounded) chain.k += 1;
    else chain.factor = Math.min(MAX_FACTOR, chain.factor * range);
    record();
  };
  /** A mandatory element: an open chain it cannot be taken from is closed. */
  const require = (set: CharSet): void => {
    if (!overlaps(set, chain.set)) reset();
  };
  const visit = (element: Element): void => {
    const { atom, min, max } = element;
    if (atom.kind === 'start' || atom.kind === 'assert' || atom.kind === 'backref') return;
    if (atom.kind === 'set') {
      totals.set = union(totals.set, atom.set);
      if (!totals.firstDone) totals.first = union(totals.first, atom.set);
      if (min >= 1) totals.firstDone = true;
      if (max > min) extend(atom.set, isWide(element), max - min + 1);
      else if (min >= 1) require(atom.set);
      return;
    }
    const inner = profileAlternatives(atom.alternatives);
    if (inner.exponential) totals.exponential = true;
    totals.set = union(totals.set, inner.set);
    if (atom.lookaround) {
      // Runs at the current position without consuming: its work adds to the chain's.
      chain.k += inner.k;
      chain.factor = Math.min(MAX_FACTOR, chain.factor * inner.factor);
      record();
      return;
    }
    if (!totals.firstDone) totals.first = union(totals.first, inner.first);
    if (min === 1 && max === 1 && atom.alternatives.length === 1) {
      // A plain group is just its contents in sequence.
      for (const child of atom.alternatives[0] as Element[]) visit(child);
      return;
    }
    if (min >= 1) totals.firstDone = true;
    if (max > min || max > 1) {
      // Repetitions that can be split from each other in more than one way backtrack exponentially
      // once the repetition count is unbounded (`(a|a)*`, `(a?a)+`).
      const splittable = inner.ambiguous || overlaps(inner.tail, inner.first) || inner.k > 0;
      if (splittable && isWide(element)) totals.exponential = true;
    }
    if (isWide(element)) {
      extend(inner.set, true, 1);
      return;
    }
    // A bounded group repeats its contents up to `max` times; keep the chain going conservatively.
    if (!isOpen(chain)) chain.set = NONE;
    chain.set = union(chain.set, inner.set);
    chain.k += inner.k * max;
    chain.factor = Math.min(MAX_FACTOR, chain.factor * inner.factor ** max * (max - min + 1));
    if (inner.ambiguous) totals.ambiguous = true;
    record();
  };
  for (const element of elements) visit(element);
  const { firstDone: _firstDone, ...rest } = totals;
  return { k: best.k, factor: best.factor, ...rest, tail: isOpen(chain) ? chain.set : NONE };
}

/**
 * Drop what cannot cause backtracking at the end of a top-level alternative: optional elements, and
 * the repetition of a final unbounded element that needs at least one character (the match succeeds
 * once it has one).
 */
function trimTail(elements: Element[]): Element[] {
  const trimmed = [...elements];
  while (trimmed.length > 0 && (trimmed.at(-1) as Element).min === 0) trimmed.pop();
  const last = trimmed.at(-1);
  if (last && last.atom.kind !== 'start' && last.atom.kind !== 'assert' && last.max > last.min) {
    trimmed[trimmed.length - 1] = { ...last, max: last.min };
  }
  return trimmed;
}

/** Fallback when the pattern cannot be parsed: every unbounded quantifier in one chain, unanchored. */
function conservativeCost(pattern: string): RegexCost {
  const unbounded = pattern.match(/[*+]|\{\d+,\d*\}/g)?.length ?? 0;
  return { exponent: unbounded + 1, factor: 1 };
}

/** The backtracking cost profile of `pattern`, compiled with the `u` flag and no other flags. */
export function regexCost(pattern: string): RegexCost {
  let alternatives: Element[][];
  try {
    alternatives = new Parser(pattern).parse();
  } catch {
    return conservativeCost(pattern);
  }
  const anchored = alternatives.every((sequence) => sequence[0]?.atom.kind === 'start');
  const profile = profileAlternatives(alternatives.map(trimTail));
  if (profile.exponential) return { exponent: Number.POSITIVE_INFINITY, factor: profile.factor };
  if (profile.k === 0) return { exponent: 1, factor: profile.factor };
  return { exponent: profile.k + (anchored ? 0 : 1), factor: profile.factor };
}

/**
 * Polynomial backtracking steps counted as one unit of the validator's work budget (about 100 ns):
 * measured on Node, `a*b` costs about 0.35 ns per n^2 and `a*a*b` about 0.13 ns per n^3, so this
 * overestimates by two to six times.
 */
const STEPS_PER_UNIT = 128;
/** Exponential backtracking paths per unit: `(a|a)*c` costs about 40 ns per 2^n path on Node. */
const PATHS_PER_UNIT = 1;

/**
 * Work units one match of a string of `length` code units may cost beyond a linear scan (which the
 * validator charges separately); 0 for a linear pattern without a factor.
 */
export function matchUnits(cost: RegexCost, length: number): number {
  if (cost.exponent <= 1 && cost.factor <= 1) return 0;
  if (cost.exponent === Number.POSITIVE_INFINITY) return (cost.factor * 2 ** Math.min(length, 1100)) / PATHS_PER_UNIT;
  return (cost.factor * length ** cost.exponent) / STEPS_PER_UNIT;
}
