import { describe, expect, it } from 'vitest';
import { limitProblem } from '../src/app/pages/swarm-spending.js';

describe('why an amount is no lower limit', () => {
  it('says nothing about an amount that can be set', () => {
    expect(limitProblem('$7.50', null)).toBeNull();
    expect(limitProblem(' 4.99 ', 5_000_000)).toBeNull();
  });

  it('says what to type instead', () => {
    expect(limitProblem('  ', null)).toBe('Enter an amount in dollars.');
    for (const text of ['abc', '-1', '1.234', '1,50']) {
      expect(limitProblem(text, null), text).toBe('Use digits, with at most two decimals, such as 5 or 7.50.');
    }
    expect(limitProblem('0.05', null)).toBe('The smallest limit is $0.10.');
    expect(limitProblem('5', 5_000_000)).toBe('Enter less than $5.00: here a limit can only be lowered.');
    expect(limitProblem('2000000', null)).toBe('The largest limit is $1000000.00.');
  });
});
