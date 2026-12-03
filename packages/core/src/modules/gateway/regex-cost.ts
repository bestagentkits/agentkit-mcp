/**
 * An upper bound on the backtracking work of one regular-expression match, so the argument validator
 * can charge a `pattern` or `patternProperties` match to its work budget before running it.
 *
 * V8's engine backtracks depth first. With the `u` flag and no other flag, matching a string of
 * length n from one start position costs at most about `factor * n^d` steps, computed right to left
 * over the pattern from what each element hands back when the rest of the pattern fails:
 *
 * - A variable element (`x*`, `x+`, `x{2,}`, a wide `x{m,n}`) gives back up to n characters, one at
 *   a time. If no character it can give back can start the rest (`^[^@]+@`, `^\d+$`), each give-back
 *   fails at once and the element only adds a linear scan. Otherwise every give-back reruns the rest,
 *   so the element multiplies the rest's cost by n: `^a*a*b` is quadratic, and so is `^\d+\.?\d+$`,
 *   because the optional `\.?` can match nothing and hand the second `\d+` a digit.
 * - A narrow variable element (`x?`, `x{1,3}`) or a choice between alternatives that can start with
 *   the same character multiplies the rest's cost by its number of choices instead.
 * - A repeated group whose iterations can each be matched only one way (alternatives start with
 *   different characters, nothing inside hands characters to what follows it) scans linearly; its
 *   exits multiply the rest like a variable element unless every alternative has a mandatory
 *   character the rest of the pattern can never match (`^(?:[a-z0-9-]+\.)+[a-z]{2,}$`), which keeps
 *   each rerun of the rest inside one iteration. A wide repetition of any other group (`(a|a)*`,
 *   `(a?a)+`) is costed as exponential, `base^n`.
 * - A lookaround runs its own match at each position it is reached, so everything before it that
 *   can give characters back reruns it.
 *
 * - A counted repetition (`x{4}`, `(?:ab){3}`, `x{900,910}`, the minimum of `x{8,}`) repeats its count
 *   on every attempt, wherever the attempt starts or is rerun, so the whole pattern's counted work
 *   is multiplied into the factor. Minimum counts (and narrow maxima) above `MAX_COUNT` are refused rather than costed.
 *
 * A pattern not anchored by a leading `^` in every top-level alternative is tried at every start
 * position, which multiplies by n once more. Optional elements at the end of a top-level alternative,
 * and the repetition of a final variable single-character element, run only on the path that
 * succeeds, so they are counted once instead of per start or per give-back (`\d+` is linear even
 * unanchored).
 *
 * Characters are abstracted to sample code points (all of ASCII and a few others) plus one symbol for
 * every other code point and one for the start and end of input. Membership is exact on the samples
 * and over-approximated for the rest, so sets overlap here whenever they can overlap in the engine;
 * every rule above only gets more expensive when sets overlap more, so the result never
 * underestimates. A pattern this reader cannot parse is costed as unboundedly exponential.
 */
export interface RegexCost {
  /**
   * Polynomial degree of the work in the matched length: 0 for a bounded amount of work, 1 for
   * linear, `Infinity` for exponential backtracking.
   */
  exponent: number;
  /** Constant multiplier: choices that rerun the rest, times a per-step allowance for pattern size. */
  factor: number;
  /** Paths per matched character when `exponent` is `Infinity`; 1 otherwise. */
  base: number;
}

/** A pattern too long or too deeply nested to analyse in bounded time. */
export class RegexTooComplex extends Error {}

/**
 * Cost of one step of a counted repetition in the polynomial steps of `STEPS_PER_UNIT` (about 0.8 ns
 * each): measured on Node, a counted loop such as `\w{200}` or `a{999}` runs at about 3 to 4 ns per
 * character, so this overestimates by about two times.
 */
const COUNTED_STEP_COST = 10;
/**
 * A wide range with a finite maximum (`x{0,5000}`) scans with a counted loop, measured at about
 * four times the cost per character of `x*`, so its scanning is multiplied by this.
 */
const COUNTED_SCAN_COST = 4;
/** The scanning price of a variable repetition: higher when V8 counts its iterations. */
const scanCost = (min: number, max: number): number =>
  max !== Number.POSITIVE_INFINITY && max - min > NARROW_RANGE ? COUNTED_SCAN_COST : 1;

/** Largest repetition count (`{m}`, `{m,n}`, `{m,}`) analysed; each attempt repeats its count. */
export const MAX_COUNT = 1000;

/** Variable quantifiers with more choices than this are treated as unbounded. */
const NARROW_RANGE = 16;
/** Factors and bases are capped here; either is already far beyond any budget at length 1. */
const MAX_FACTOR = 1e12;
/** Longest pattern analysed; the validator's own cap is far lower. */
const MAX_PATTERN_LENGTH = 4096;
/** Deepest group nesting analysed; analysis recursion is proportional to it. */
export const MAX_NESTING = 256;

/** Sample code points: all of ASCII plus representatives of Latin-1, separators, CJK and astral. */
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
const SAMPLE_INDEX = new Map(SAMPLES.map((code, i) => [code, i]));
/** Symbol for every code point that is not a sample. */
const OTHER = SAMPLES.length;
/** Symbol for the start or end of the input, so `^` and `$` alternatives are seen to overlap. */
const EDGE = OTHER + 1;
const WORDS = Math.ceil((EDGE + 1) / 32);

/** A set of abstract symbols as a bitset. */
type CharSet = readonly number[];

function withBits(indices: Iterable<number>): CharSet {
  const words = new Array<number>(WORDS).fill(0);
  for (const index of indices) words[index >>> 5] = (words[index >>> 5] as number) | (1 << (index & 31));
  return words;
}
function sampleSet(test: (code: number) => boolean, other: boolean): CharSet {
  const indices = SAMPLES.flatMap((code, i) => (test(code) ? [i] : []));
  return withBits(other ? [...indices, OTHER] : indices);
}
const union = (a: CharSet, b: CharSet): CharSet => a.map((word, i) => word | (b[i] as number));
const overlaps = (a: CharSet, b: CharSet): boolean => a.some((word, i) => (word & (b[i] as number)) !== 0);

const EMPTY: CharSet = withBits([]);
/** Every character (not the input edge). */
const ANY: CharSet = sampleSet(() => true, true);
/** Every symbol, for constructs that may look at anything. */
const ALL: CharSet = union(ANY, withBits([EDGE]));
const SAMPLE_MASK: CharSet = sampleSet(() => true, false);
const EDGE_SET: CharSet = withBits([EDGE]);
/** The complement: exact on the samples, and other code points may be in it. */
const negate = (a: CharSet): CharSet =>
  union(
    a.map((word, i) => ~word & (SAMPLE_MASK[i] as number)),
    withBits([OTHER]),
  );

const LINE_TERMINATORS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);
const DOT = sampleSet((code) => !LINE_TERMINATORS.has(code), true);
const DIGIT = sampleSet((code) => code >= 0x30 && code <= 0x39, false);
/** Without the `i` flag `\w` is ASCII only. */
const WORD = sampleSet((code) => /\w/u.test(String.fromCodePoint(code)), false);
/** `\s` also matches non-sample spaces (U+1680, U+2000..U+200A, U+3000, ...). */
const SPACE = sampleSet((code) => /\s/u.test(String.fromCodePoint(code)), true);

function literal(code: number): CharSet {
  const index = SAMPLE_INDEX.get(code);
  return withBits([index ?? OTHER]);
}

/** Samples in `[lo, hi]`, plus "other" when the range holds any code point that is not a sample. */
function range(lo: number, hi: number): CharSet {
  const inside = SAMPLES.filter((code) => code >= lo && code <= hi).length;
  return sampleSet((code) => code >= lo && code <= hi, hi - lo + 1 > inside);
}

const propertyCache = new Map<string, CharSet>();
/** A Unicode property escape, exact on the samples (the validator already compiled the pattern). */
function property(source: string): CharSet {
  let set = propertyCache.get(source);
  if (!set) {
    let test: RegExp;
    try {
      test = new RegExp(`^${source}$`, 'u');
    } catch {
      throw new ParseFailure();
    }
    set = sampleSet((code) => test.test(String.fromCodePoint(code)), true);
    propertyCache.set(source, set);
  }
  return set;
}

/** What a node can consume, which characters it can start with, and whether it can match empty. */
interface Info {
  chars: CharSet;
  first: CharSet;
  nullable: boolean;
  /** Whether it can read past what it consumes (a lookaround or a backreference). */
  reads: boolean;
}

interface Sequence {
  elements: Element[];
  info: Info;
  /** Single-character matches one attempt can make, with counted repetitions multiplied out. */
  work: number;
  /** The same with every repetition counted once. */
  plain: number;
  /** Fewest characters a match consumes. */
  minLength: number;
}
type Atom =
  | { kind: 'set'; set: CharSet }
  | { kind: 'group'; alternatives: Sequence[]; look: 'ahead' | 'behind' | undefined; info: Info }
  | { kind: 'edge'; start: boolean }
  | { kind: 'boundary' }
  | { kind: 'backref' };
interface Element {
  atom: Atom;
  min: number;
  max: number;
  info: Info;
}

class ParseFailure extends Error {}

const SET_INFO = (set: CharSet): Info => ({ chars: set, first: set, nullable: false, reads: false });

function atomInfo(atom: Atom): Info {
  switch (atom.kind) {
    case 'set':
      return SET_INFO(atom.set);
    case 'group':
      return atom.info;
    case 'edge':
      return { chars: EMPTY, first: EDGE_SET, nullable: false, reads: false };
    case 'boundary':
      return { chars: EMPTY, first: EMPTY, nullable: true, reads: false };
    case 'backref':
      return { chars: ANY, first: ALL, nullable: true, reads: true };
  }
}

function elementInfo(atom: Atom, min: number, max: number): Info {
  if (max === 0) return { chars: EMPTY, first: EMPTY, nullable: true, reads: false };
  const info = atomInfo(atom);
  return min === 0 ? { ...info, nullable: true } : info;
}

function sequenceInfo(elements: Element[]): Info {
  let chars = EMPTY;
  let first = EMPTY;
  let nullable = true;
  let reads = false;
  for (const element of elements) {
    chars = union(chars, element.info.chars);
    if (nullable) first = union(first, element.info.first);
    nullable = nullable && element.info.nullable;
    reads = reads || element.info.reads;
  }
  return { chars, first, nullable, reads };
}

function alternativesInfo(alternatives: Sequence[]): Info {
  return alternatives.reduce<Info>(
    (acc, { info }) => ({
      chars: union(acc.chars, info.chars),
      first: union(acc.first, info.first),
      nullable: acc.nullable || info.nullable,
      reads: acc.reads || info.reads,
    }),
    { chars: EMPTY, first: EMPTY, nullable: false, reads: false },
  );
}

/**
 * How many times one attempt runs an element's atom regardless of the input: its count when the range
 * is narrow, its minimum when it is wide (the variable part of a wide range is costed per character
 * of the input instead).
 */
function attemptCount(min: number, max: number): number {
  if (max === 0) return 0;
  return max - min > NARROW_RANGE ? Math.max(min, 1) : max;
}

/** Fewest characters one match of an atom consumes. */
function atomMinLength(atom: Atom): number {
  if (atom.kind === 'set') return 1;
  if (atom.kind !== 'group' || atom.look) return 0;
  return Math.min(...atom.alternatives.map((alternative) => alternative.minLength));
}

/** An atom's work and plain work (see `Sequence`). */
function atomWork(atom: Atom): [number, number] {
  if (atom.kind !== 'group') return [1, 1];
  let work = 0;
  let plain = 0;
  for (const alternative of atom.alternatives) {
    work = capped(work + alternative.work);
    plain += alternative.plain;
  }
  return [work, plain];
}

const QUANTIFIER = /\{(\d+)(,(\d*))?\}/y;
const BRACED_HEX = /\{([0-9a-fA-F]+)\}/y;
const HEX4 = /[0-9a-fA-F]{4}/y;
const HEX2 = /[0-9a-fA-F]{2}/y;

/** A single-pass recursive-descent reader for the `u`-flag syntax the validator already compiled. */
class Parser {
  private i = 0;
  private depth = 0;
  /** Elements and alternatives read, for the per-step allowance. */
  weight = 0;
  constructor(private readonly source: string) {}

  parse(): Sequence[] {
    const alternatives = this.alternatives();
    if (this.i !== this.source.length) throw new ParseFailure();
    return alternatives;
  }

  private peek(offset = 0): string | undefined {
    return this.source[this.i + offset];
  }

  private sticky(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.i;
    const match = pattern.exec(this.source);
    if (match) this.i += match[0].length;
    return match;
  }

  private alternatives(): Sequence[] {
    const result: Sequence[] = [this.sequence()];
    while (this.peek() === '|') {
      this.i += 1;
      result.push(this.sequence());
    }
    this.weight += result.length;
    return result;
  }

  private sequence(): Sequence {
    const elements: Element[] = [];
    let totalWork = 0;
    let totalPlain = 0;
    let minLength = 0;
    while (this.i < this.source.length && this.peek() !== '|' && this.peek() !== ')') {
      const atom = this.atom();
      const [min, max] = this.quantifier();
      elements.push({ atom, min, max, info: elementInfo(atom, min, max) });
      this.weight += 1;
      const [work, plain] = atomWork(atom);
      totalWork += work * attemptCount(min, max);
      totalPlain += plain;
      minLength += min * atomMinLength(atom);
    }
    return { elements, info: sequenceInfo(elements), work: totalWork, plain: totalPlain, minLength };
  }

  private quantifier(): [number, number] {
    const char = this.peek();
    let result: [number, number];
    if (char === '*') result = [0, Number.POSITIVE_INFINITY];
    else if (char === '+') result = [1, Number.POSITIVE_INFINITY];
    else if (char === '?') result = [0, 1];
    else if (char === '{') {
      const match = this.sticky(QUANTIFIER);
      if (!match) throw new ParseFailure();
      const min = Number(match[1]);
      const max = match[2] === undefined ? min : match[3] === '' ? Number.POSITIVE_INFINITY : Number(match[3]);
      // A wide range's maximum adds no work per attempt (its variable part is costed per input
      // character), so only the minimum and a narrow range's maximum are capped.
      if (min > MAX_COUNT || (max - min <= NARROW_RANGE && max > MAX_COUNT)) {
        throw new RegexTooComplex(`A pattern repeats something more than ${MAX_COUNT} times`);
      }
      if (this.peek() === '?') this.i += 1;
      return [min, max];
    } else return [1, 1];
    this.i += 1;
    // A lazy quantifier explores the same choices in the other order; the bound is the same.
    if (this.peek() === '?') this.i += 1;
    return result;
  }

  private atom(): Atom {
    const char = this.peek();
    if (char === '(') return this.group();
    if (char === '[') return { kind: 'set', set: this.characterClass() };
    this.i += 1;
    if (char === '.') return { kind: 'set', set: DOT };
    if (char === '^' || char === '$') return { kind: 'edge', start: char === '^' };
    if (char === '\\') return this.escape(false);
    const code = this.source.codePointAt(this.i - 1) as number;
    if (code > 0xffff) this.i += 1;
    return { kind: 'set', set: literal(code) };
  }

  private group(): Atom {
    this.i += 1;
    this.depth += 1;
    if (this.depth > MAX_NESTING) throw new RegexTooComplex(`A pattern nests groups deeper than ${MAX_NESTING}`);
    let look: 'ahead' | 'behind' | undefined;
    if (this.peek() === '?') {
      const next = this.source.slice(this.i, this.i + 3);
      if (next.startsWith('?:')) this.i += 2;
      else if (next.startsWith('?=') || next.startsWith('?!')) {
        this.i += 2;
        look = 'ahead';
      } else if (next === '?<=' || next === '?<!') {
        this.i += 3;
        look = 'behind';
      } else if (next.startsWith('?<')) {
        const close = this.source.indexOf('>', this.i);
        if (close < 0) throw new ParseFailure();
        this.i = close + 1;
      } else throw new ParseFailure();
    }
    const alternatives = this.alternatives();
    if (this.peek() !== ')') throw new ParseFailure();
    this.i += 1;
    this.depth -= 1;
    // A lookaround consumes nothing but may read anything, so whatever precedes it must rerun it.
    const info: Info = look ? { chars: ANY, first: ALL, nullable: true, reads: true } : alternativesInfo(alternatives);
    return { kind: 'group', alternatives, look, info };
  }

  /** An escape after its backslash; `inClass` reads `\b` as backspace and refuses references. */
  private escape(inClass: boolean): Atom {
    const char = this.peek();
    if (char === undefined) throw new ParseFailure();
    this.i += 1;
    const set = (value: CharSet): Atom => ({ kind: 'set', set: value });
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
        return inClass ? set(literal(8)) : { kind: 'boundary' };
      case 'B':
        if (inClass) throw new ParseFailure();
        return { kind: 'boundary' };
      case 'p':
      case 'P': {
        const close = this.source.indexOf('}', this.i);
        if (this.peek() !== '{' || close < 0) throw new ParseFailure();
        const source = `\\${char}${this.source.slice(this.i, close + 1)}`;
        this.i = close + 1;
        return set(property(source));
      }
      case 'k': {
        if (inClass) throw new ParseFailure();
        const close = this.source.indexOf('>', this.i);
        if (close < 0) throw new ParseFailure();
        this.i = close + 1;
        return { kind: 'backref' };
      }
      case 'u': {
        const braced = this.sticky(BRACED_HEX);
        if (braced) return set(literal(Number.parseInt(braced[1] as string, 16)));
        const hex = this.sticky(HEX4);
        if (!hex) throw new ParseFailure();
        const code = Number.parseInt(hex[0], 16);
        // A surrogate pair written as two `\u` escapes is one astral code point.
        if (code >= 0xd800 && code <= 0xdbff && this.source.startsWith('\\u', this.i)) {
          this.i += 2;
          const low = this.sticky(HEX4);
          if (!low) throw new ParseFailure();
          return set(literal(0x10000 + ((code - 0xd800) << 10) + (Number.parseInt(low[0], 16) - 0xdc00)));
        }
        return set(literal(code));
      }
      case 'x': {
        const hex = this.sticky(HEX2);
        if (!hex) throw new ParseFailure();
        return set(literal(Number.parseInt(hex[0], 16)));
      }
      case 'c': {
        const letter = this.peek();
        if (letter === undefined || !/[A-Za-z]/.test(letter)) throw new ParseFailure();
        this.i += 1;
        return set(literal((letter.codePointAt(0) as number) % 32));
      }
      case 'n':
        return set(literal(0x0a));
      case 'r':
        return set(literal(0x0d));
      case 't':
        return set(literal(0x09));
      case 'v':
        return set(literal(0x0b));
      case 'f':
        return set(literal(0x0c));
      case '0':
        return set(literal(0));
      default:
        if (/[1-9]/.test(char)) {
          if (inClass) throw new ParseFailure();
          while (this.peek() !== undefined && /\d/.test(this.peek() as string)) this.i += 1;
          return { kind: 'backref' };
        }
        // With `u` only syntax characters (and `-` in a class) may be escaped; all are ASCII.
        return set(literal(char.codePointAt(0) as number));
    }
  }

  /** One class member: its set, and its code point when it is a single character. */
  private classMember(): { set: CharSet; code?: number } {
    if (this.peek() === '\\') {
      this.i += 1;
      const start = this.i;
      const escaped = this.escape(true);
      if (escaped.kind !== 'set') throw new ParseFailure();
      const text = this.source.slice(start, this.i);
      if (/^[dDwWsSpP]/.test(text)) return { set: escaped.set };
      return { set: escaped.set, code: codeOfEscape(text) };
    }
    const code = this.source.codePointAt(this.i) as number;
    this.i += code > 0xffff ? 2 : 1;
    return { set: literal(code), code };
  }

  private characterClass(): CharSet {
    this.i += 1;
    const negated = this.peek() === '^';
    if (negated) this.i += 1;
    let set = EMPTY;
    while (this.peek() !== ']') {
      if (this.peek() === undefined) throw new ParseFailure();
      const from = this.classMember();
      if (this.peek() === '-' && this.peek(1) !== ']' && this.peek(1) !== undefined) {
        this.i += 1;
        const to = this.classMember();
        if (from.code === undefined || to.code === undefined) throw new ParseFailure();
        set = union(set, range(from.code, to.code));
      } else set = union(set, from.set);
    }
    this.i += 1;
    return negated ? negate(set) : set;
  }
}

/** The code point of a single-character escape body (the text after the backslash). */
function codeOfEscape(text: string): number {
  const simple: Record<string, number> = { b: 8, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, f: 0x0c, '0': 0 };
  const head = text[0] as string;
  if (head in simple && text.length === 1) return simple[head] as number;
  if (head === 'c') return (text.codePointAt(1) as number) % 32;
  if (head === 'x') return Number.parseInt(text.slice(1), 16);
  if (head === 'u') {
    if (text[1] === '{') return Number.parseInt(text.slice(2, -1), 16);
    const high = Number.parseInt(text.slice(1, 5), 16);
    if (text.length > 5) return 0x10000 + ((high - 0xd800) << 10) + (Number.parseInt(text.slice(7, 11), 16) - 0xdc00);
    return high;
  }
  return text.codePointAt(0) as number;
}

/**
 * How an element changes the cost of the rest of the pattern after it. If the rest costs
 * `f * n^d` steps from one position, the element and the rest cost `f * m * n^max(d + a, b)`.
 *
 * Counted work (the extra matches of `x{4}` or `(?:ab){3}` beyond the one step every element is
 * allowed) is additive rather than multiplicative: the element itself costs `w * n^we` counted
 * steps, and it runs the rest up to `wm * n^wa` times. That is usually the same as `m * n^a`, but a
 * repetition whose exits each rerun the rest inside one iteration reruns it once per exit.
 */
interface Transform {
  a: number;
  b: number;
  m: number;
  w: number;
  we: number;
  wa: number;
  wm: number;
}
const shape = (a: number, b: number, m: number): Transform => ({ a, b, m, w: 0, we: 0, wa: a, wm: m });
const IDENTITY: Transform = shape(0, 0, 1);
const capped = (value: number): number => Math.min(MAX_FACTOR, value);
/** Counted work `w * n^we` added to a transform. */
function withWork(t: Transform, w: number, we: number): Transform {
  if (w <= 0) return t;
  return { ...t, w: capped(t.w + w), we: t.w > 0 ? Math.max(t.we, we) : we };
}
/** `outer` applied after `inner`: the transform of `outer` followed by `inner`. */
const compose = (outer: Transform, inner: Transform): Transform =>
  withWork(
    {
      a: outer.a + inner.a,
      b: Math.max(inner.b + outer.a, outer.b),
      m: capped(outer.m * inner.m),
      w: outer.w,
      we: outer.we,
      wa: outer.wa + inner.wa,
      wm: capped(outer.wm * inner.wm),
    },
    capped(outer.wm * inner.w),
    outer.wa + inner.we,
  );
/** Either of two alternatives: both may run, so their counted work adds up. */
const join = (x: Transform, y: Transform): Transform =>
  withWork(
    {
      a: Math.max(x.a, y.a),
      b: Math.max(x.b, y.b),
      m: Math.max(x.m, y.m),
      w: x.w,
      we: x.we,
      wa: Math.max(x.wa, y.wa),
      wm: Math.max(x.wm, y.wm),
    },
    y.w,
    y.we,
  );
/** Degree of a transform applied to a rest that costs a constant. */
const degreeOf = (t: Transform): number => Math.max(t.a, t.b);

interface Context {
  /** Inside a lookbehind, which matches right to left: nothing is assumed to be determined. */
  reverse: boolean;
  /** Paths per character of the exponential repetitions found; 1 when there are none. */
  base: number;
  /** Counted work inside exponential repetitions, charged once per path. */
  exponentialWork: number;
}

const isWide = (min: number, max: number): boolean => max - min > NARROW_RANGE;

/** A variable element over `set`, followed by a rest that can start with `next`. */
function variable(set: CharSet, min: number, max: number, next: CharSet, context: Context): Transform {
  const reruns = context.reverse || overlaps(set, next);
  const extra = (attemptCount(min, max) - 1) * COUNTED_STEP_COST;
  const price = scanCost(min, max);
  if (isWide(min, max)) return withWork(reruns ? shape(1, 0, price) : shape(0, 1, price), extra, 0);
  return withWork(reruns ? shape(0, 0, max - min + 1) : IDENTITY, extra, 0);
}

function analyseSequence(elements: readonly Element[], next: CharSet, rest: CharSet, context: Context): Transform {
  let transform = IDENTITY;
  let follow = next;
  let after = rest;
  for (let i = elements.length - 1; i >= 0; i--) {
    const element = elements[i] as Element;
    transform = compose(analyseElement(element, follow, after, context), transform);
    follow = element.info.nullable ? union(element.info.first, follow) : element.info.first;
    after = union(element.info.chars, after);
  }
  return transform;
}

/** The choice between `alternatives` (and skipping them, when `skip`), each followed by `next`. */
function analyseChoice(
  alternatives: readonly Sequence[],
  next: CharSet,
  rest: CharSet,
  skip: boolean,
  context: Context,
): { transform: Transform; ambiguous: boolean } {
  let transform = IDENTITY;
  let seen = skip ? next : EMPTY;
  let ambiguous = false;
  for (const alternative of alternatives) {
    transform = join(transform, analyseSequence(alternative.elements, next, rest, context));
    const starts = alternative.info.nullable ? union(alternative.info.first, next) : alternative.info.first;
    if (context.reverse || overlaps(starts, seen)) ambiguous = true;
    seen = union(seen, starts);
  }
  const choices = alternatives.length + (skip ? 1 : 0);
  if (ambiguous) {
    transform = { ...transform, m: capped(transform.m * choices), wm: capped(transform.wm * choices) };
  }
  return { transform, ambiguous };
}

/** Every alternative has a mandatory character that nothing after the group can consume. */
function confined(alternatives: readonly Sequence[], rest: CharSet): boolean {
  return alternatives.every((alternative) =>
    alternative.elements.some(
      (element) => element.atom.kind === 'set' && element.min >= 1 && !overlaps(element.atom.set, rest),
    ),
  );
}

function analyseRepetition(element: Element, next: CharSet, rest: CharSet, context: Context): Transform {
  const { min, max } = element;
  const group = element.atom as Extract<Atom, { kind: 'group' }>;
  const { first, chars, reads } = group.info;
  const { transform: body, ambiguous } = analyseChoice(
    group.alternatives,
    union(first, next),
    union(rest, chars),
    false,
    context,
  );
  const unbounded = max > NARROW_RANGE;
  // A bounded repetition runs its whole body up to `max` times per attempt; an unbounded one's
  // plain work is the linear scan below.
  const repeatedWork = (max - 1) * group.alternatives.reduce((sum, alt) => sum + alt.work, 0) * COUNTED_STEP_COST;
  if (!context.reverse && !ambiguous && body.a === 0 && body.m === 1) {
    // Each iteration matches one way. Without lookarounds or references, iterations scan disjoint
    // spans, so all of them together are a linear scan; otherwise each may read to the end.
    const scan = unbounded ? (reads ? degreeOf(body) + 1 : Math.max(body.b, 1)) : body.b;
    const repeats = (!unbounded && reads ? max : 1) * scanCost(min, max);
    // Every iteration but a failing last one consumes at least the body's minimum length, so an
    // unbounded repetition runs its body's counted work at most n / minimum + 1 times per attempt.
    const minimum = Math.max(1, Math.min(...group.alternatives.map((alt) => alt.minLength)));
    const own = unbounded
      ? withWork(IDENTITY, body.w * (1 / minimum + 1), body.we + 1)
      : withWork(withWork(IDENTITY, body.w * max, body.we), repeatedWork, 0);
    const exits = (shapeOfExits: Transform): Transform => withWork(shapeOfExits, own.w, own.we);
    if (min === max || !overlaps(first, next)) return exits(shape(0, scan, repeats));
    // Giving an iteration back hands its first character to the rest of the pattern. When every
    // iteration holds a character the rest cannot match, each rerun stays inside one iteration, so
    // the polynomial cost doubles at most, but the rest still runs once per exit.
    if (confined(group.alternatives, rest)) return exits({ ...shape(0, scan, 2 * repeats), wa: 1, wm: 2 });
    if (isWide(min, max)) return exits(shape(1, scan, repeats));
    return exits(shape(0, scan, repeats * (max - min + 1)));
  }
  if (unbounded) {
    // Iterations that can be split from each other in more than one way: each matched character
    // can start a new iteration or continue one, choosing among the body's paths.
    context.base = capped(context.base * 2 * body.m * 2 ** Math.max(body.a, body.b));
    context.exponentialWork = capped(context.exponentialWork + body.w);
    return IDENTITY;
  }
  let transform: Transform = shape(0, 0, max - min + 1);
  for (let i = 0; i < max; i++) transform = compose(body, transform);
  return withWork(transform, repeatedWork, 0);
}

function analyseElement(element: Element, next: CharSet, rest: CharSet, context: Context): Transform {
  const { atom, min, max } = element;
  if (max === 0) return IDENTITY;
  switch (atom.kind) {
    case 'edge':
    case 'boundary':
      return IDENTITY;
    case 'backref':
      // Matches a captured text of any length: costed as a variable run of any character.
      return variable(ANY, 0, Number.POSITIVE_INFINITY, next, context);
    case 'set':
      return min === max
        ? withWork(IDENTITY, (attemptCount(min, max) - 1) * COUNTED_STEP_COST, 0)
        : variable(atom.set, min, max, next, context);
    case 'group': {
      if (atom.look) {
        // Atomic: it runs to completion where it is reached and is never re-entered by backtracking.
        const reverse = context.reverse;
        context.reverse = reverse || atom.look === 'behind';
        const cost = analyseChoice(atom.alternatives, EMPTY, EMPTY, false, context).transform;
        context.reverse = reverse;
        return withWork(shape(0, degreeOf(cost), cost.m), cost.w, cost.we);
      }
      if (max <= 1) return analyseChoice(atom.alternatives, next, rest, min === 0, context).transform;
      return analyseRepetition(element, next, rest, context);
    }
  }
}

/**
 * One top-level alternative's degree and factor. Trailing optional elements are reached only on
 * the succeeding path, so they cost once, not per start; neither does the repetition of a final
 * variable single-character element beyond its minimum.
 */
function analyseTop(
  sequence: Sequence,
  anchored: boolean,
  context: Context,
): { degree: number; factor: number; work: number; workDegree: number } {
  let split = sequence.elements.length;
  while (split > 0 && (sequence.elements[split - 1] as Element).min === 0) split -= 1;
  const prefix = sequence.elements.slice(0, split);
  const last = prefix.at(-1);
  if (last && last.atom.kind === 'set' && last.max > last.min) {
    prefix[prefix.length - 1] = { ...last, max: last.min };
  }
  const head = analyseSequence(prefix, EMPTY, EMPTY, context);
  const tail = analyseSequence(sequence.elements.slice(split), EMPTY, EMPTY, context);
  // Counted work runs once per start of an unanchored pattern, and the tail's once in all.
  const headWork = withWork(IDENTITY, head.w, head.we + (anchored ? 0 : 1));
  const work = withWork(headWork, tail.w, tail.we);
  return {
    degree: Math.max(degreeOf(head) + (anchored ? 0 : 1), degreeOf(tail)),
    factor: capped(head.m * tail.m),
    work: work.w,
    workDegree: work.we,
  };
}

const UNBOUNDED: RegexCost = { exponent: Number.POSITIVE_INFINITY, factor: MAX_FACTOR, base: MAX_FACTOR };

/**
 * The backtracking cost profile of `pattern`, compiled with the `u` flag and no other flags. Runs in
 * time linear in the pattern length. Throws `RegexTooComplex` past the length, nesting or count cap.
 */
export function regexCost(pattern: string): RegexCost {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new RegexTooComplex(`A pattern is longer than ${MAX_PATTERN_LENGTH} characters`);
  }
  const parser = new Parser(pattern);
  let alternatives: Sequence[];
  try {
    alternatives = parser.parse();
  } catch (error) {
    if (error instanceof RegexTooComplex) throw error;
    return UNBOUNDED;
  }
  const anchored = alternatives.every((sequence) => {
    const head = sequence.elements[0];
    return head !== undefined && head.atom.kind === 'edge' && head.atom.start && head.min >= 1;
  });
  const context: Context = { reverse: false, base: 1, exponentialWork: 0 };
  // 0 when one anchored attempt does a bounded amount of work whatever the input length.
  let exponent = 0;
  let factor = 0;
  let work = 0;
  let workDegree = 0;
  for (const sequence of alternatives) {
    const cost = analyseTop(sequence, anchored, context);
    exponent = Math.max(exponent, cost.degree);
    factor = capped(factor + cost.factor);
    work = capped(work + cost.work);
    if (cost.work > 0) workDegree = Math.max(workDegree, cost.workDegree);
  }
  // Each step of a match tries up to every element of the pattern; a quarter is a generous average.
  factor = capped(factor * Math.max(1, Math.ceil(parser.weight / 4)));
  // Counted work, priced per counted step and reached as often as its element runs, is added to
  // the polynomial: f * n^d + w * n^e <= (f + w) * n^max(d, e).
  if (context.base > 1) {
    // Each exponential path may rerun the polynomial rest and all counted work:
    // (n + 1)^d <= (2^d)^n for every n >= 1.
    const counted = alternatives.reduce((sum, sequence) => capped(sum + sequence.work - sequence.plain), 0);
    factor = capped(factor + work + context.exponentialWork + counted * COUNTED_STEP_COST);
    const degree = Math.max(exponent, workDegree);
    return { exponent: Number.POSITIVE_INFINITY, factor, base: capped(context.base * 2 ** degree) };
  }
  return { exponent: Math.max(exponent, workDegree), factor: capped(factor + work), base: 1 };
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
 * validator charges separately); 0 for a linear pattern without a factor. Lengths are counted from 1
 * so that a pattern whose cost comes from its own size is charged even on an empty string.
 */
export function matchUnits(cost: RegexCost, length: number): number {
  if (cost.exponent <= 1 && cost.factor <= 1) return 0;
  if (cost.exponent === Number.POSITIVE_INFINITY) {
    return (cost.factor * cost.base ** Math.min(length, 1100)) / PATHS_PER_UNIT;
  }
  return (cost.factor * (length + 1) ** cost.exponent) / STEPS_PER_UNIT;
}
