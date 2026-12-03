import { describe, expect, it } from 'vitest';
import { MAX_NESTING, matchUnits, RegexTooComplex, regexCost } from '../../src/modules/gateway/regex-cost.js';

const nested = (depth: number): string => `${'('.repeat(depth)}a${')'.repeat(depth)}`;

describe('regexCost', () => {
  it.each([
    '^[A-Za-z0-9+/]*={0,2}$',
    '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    '^\\d{4}-\\d{2}-\\d{2}$',
    '^[a-z0-9-]+$',
    '^a*b',
    '^\\p{L}+$',
    '^[\\u0400-\\u04FF]+$',
    '^https?://[^\\s/$.?#].[^\\s]*$',
    '^(?=.*\\d).{8,}$',
    '^(?:\\d{1,3}\\.)+$',
    '^(\\d{1,3}\\.){3}\\d{1,3}$',
    '^(ab?)+$',
    // Repeated groups that start with a separator the repeated part cannot match.
    '^[a-z0-9]+(?:-[a-z0-9]+)*$',
    '^[a-z]+(\\.[a-z]+)*$',
    '^\\d+(\\.\\d+)?$',
    // Every iteration ends with a dot the rest cannot match, so the rest reruns inside one label.
    '^(?:[a-z0-9-]+\\.)+[a-z]{2,}$',
    // A trailing quantifier that needs one character, unanchored, succeeds at the first match.
    '\\d+',
    '[a-z]+',
    'abc',
  ])('treats %s as linear', (pattern) => {
    expect(regexCost(pattern)).toMatchObject({ exponent: 1, base: 1 });
  });

  it.each([
    ['a*b', 2],
    ['[a-z]+$', 2],
    ['^a*a*b', 2],
    ['^\\w+\\d+$', 2],
    ['^a*b|c', 2],
    // An optional element that can match nothing does not separate the quantifiers around it.
    ['^\\d+\\.?\\d+$', 2],
    ['^[a-z]+_?[a-z]+$', 2],
    ['^\\w+\\s?\\w+$', 2],
    ['^a+b?a+b?a+$', 3],
    // The dot can be taken by the second run, so a string of dots is quadratic.
    ['^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$', 2],
    ['a*a*b', 3],
    ['^a*a*a*b', 3],
    ['.*x.*y', 3],
    // Each of the n^2 splits of the first runs reruns the quadratic second half, from n starts.
    ['a*a*xb*b*c', 4],
    // Every give-back of `a*` reruns the lookahead, which scans the rest.
    ['^a*(?=a*b)', 2],
    // Nothing inside a lookbehind is assumed to be determined, so this overestimates (n^2 in V8).
    ['^a*(?<=b*a*)c', 3],
  ])('gives %s exponent %d', (pattern, exponent) => {
    expect(regexCost(pattern).exponent).toBe(exponent);
  });

  it('treats ambiguous repeated groups as exponential', () => {
    for (const pattern of ['^(a|a)*c$', '^(a?a)+$', '(\\w|\\d)+x', '(a+)+', '^(?:\\d{1,3}\\.?)+$', '^(x+y?)+z']) {
      expect(regexCost(pattern)).toMatchObject({ exponent: Number.POSITIVE_INFINITY });
      expect(regexCost(pattern).base).toBeGreaterThanOrEqual(2);
    }
  });

  it('multiplies the choices of ambiguous alternatives into the factor', () => {
    // Each group can match the empty string or the input edge in two ways: 2^30 paths on "".
    for (const pattern of [
      `${'(?:|)'.repeat(30)}x`,
      `${'(?:^|$)'.repeat(30)}x`,
      `${'a?'.repeat(30)}${'a'.repeat(30)}`,
    ]) {
      expect(matchUnits(regexCost(pattern), 0)).toBeGreaterThan(1_000_000);
    }
  });

  it('analyses each group once, in time linear in the pattern', () => {
    const start = performance.now();
    expect(regexCost(nested(255))).toMatchObject({ exponent: 1 });
    expect(regexCost(`^${'(?:a|b)'.repeat(70)}$`)).toMatchObject({ exponent: 1 });
    expect(performance.now() - start).toBeLessThan(50);
  });

  it('refuses nesting past the cap', () => {
    expect(() => regexCost(nested(MAX_NESTING))).not.toThrow();
    expect(() => regexCost(nested(MAX_NESTING + 1))).toThrow(RegexTooComplex);
  });

  it('charges only work beyond a linear scan, counting lengths from one', () => {
    expect(matchUnits({ exponent: 1, factor: 1, base: 1 }, 1_000_000)).toBe(0);
    expect(matchUnits({ exponent: 2, factor: 1, base: 1 }, 1_279)).toBe(12_800);
    expect(matchUnits({ exponent: 2, factor: 4, base: 1 }, 0)).toBe(4 / 128);
    expect(matchUnits({ exponent: Number.POSITIVE_INFINITY, factor: 1, base: 2 }, 10)).toBe(1_024);
    expect(matchUnits({ exponent: Number.POSITIVE_INFINITY, factor: 1, base: 2 }, 5_000)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});
