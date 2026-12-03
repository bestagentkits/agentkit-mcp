import { describe, expect, it } from 'vitest';
import { classifyToolRisk, parseAnnotations } from '../../src/policy/index.js';

describe('classifyToolRisk', () => {
  it('treats destructiveHint as destructive whatever else is declared', () => {
    expect(classifyToolRisk({ destructiveHint: true, readOnlyHint: true })).toEqual({
      risk: 'destructive',
      hinted: false,
    });
  });

  it('marks a bare read-only hint as an unverified read', () => {
    expect(classifyToolRisk({ readOnlyHint: true })).toEqual({ risk: 'read', hinted: true });
    expect(classifyToolRisk({ readOnlyHint: true, destructiveHint: false })).toEqual({ risk: 'read', hinted: true });
  });

  it('fails closed to unknown for absent, malformed or non-boolean hints', () => {
    for (const value of [null, undefined, {}, { readOnlyHint: 'true' }, { readOnlyHint: false }]) {
      expect(classifyToolRisk(value)).toEqual({ risk: 'unknown', hinted: false });
    }
  });

  it('parses the annotations column defensively', () => {
    expect(parseAnnotations('{"readOnlyHint":true}')).toEqual({ readOnlyHint: true });
    expect(parseAnnotations('not json')).toBeNull();
    expect(parseAnnotations('[true]')).toBeNull();
    expect(parseAnnotations(null)).toBeNull();
  });
});
