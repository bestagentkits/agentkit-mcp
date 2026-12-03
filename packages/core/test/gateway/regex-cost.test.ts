import { describe, expect, it } from 'vitest';
import { matchUnits, regexCost } from '../../src/modules/gateway/regex-cost.js';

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
    '^(ab?)+$',
    // A trailing quantifier that needs one character, unanchored, succeeds at the first match.
    '\\d+',
    '[a-z]+',
    'abc',
  ])('treats %s as linear', (pattern) => {
    expect(regexCost(pattern)).toEqual({ exponent: 1, factor: 1 });
  });

  it.each([
    ['a*b', 2],
    ['[a-z]+$', 2],
    ['^a*a*b', 2],
    ['^\\w+\\d+$', 2],
    ['^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$', 2],
    ['^a*b|c', 2],
    ['a*a*b', 3],
    ['^a*a*a*b', 3],
    ['.*x.*y', 3],
  ])('gives %s exponent %d', (pattern, exponent) => {
    expect(regexCost(pattern).exponent).toBe(exponent);
  });

  it('treats ambiguous repeated groups as exponential', () => {
    for (const pattern of ['^(a|a)*c$', '^(a?a)+$', '(\\w|\\d)+x']) {
      expect(regexCost(pattern).exponent).toBe(Number.POSITIVE_INFINITY);
    }
  });

  it('multiplies narrow variable quantifiers in a chain into the factor', () => {
    expect(regexCost('^(\\d{1,3}\\.){3}\\d{1,3}$')).toEqual({ exponent: 1, factor: 81 });
  });

  it('charges only work beyond a linear scan', () => {
    expect(matchUnits({ exponent: 1, factor: 1 }, 1_000_000)).toBe(0);
    expect(matchUnits({ exponent: 2, factor: 1 }, 1_280)).toBe(12_800);
    expect(matchUnits({ exponent: Number.POSITIVE_INFINITY, factor: 1 }, 10)).toBe(1_024);
    expect(matchUnits({ exponent: Number.POSITIVE_INFINITY, factor: 1 }, 5_000)).toBe(Number.POSITIVE_INFINITY);
  });
});
