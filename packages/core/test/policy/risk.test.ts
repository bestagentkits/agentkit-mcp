import { describe, expect, it } from 'vitest';
import { classifyToolRisk, parseAnnotations } from '../../src/policy/index.js';
import { mayHaveChanged } from '../../src/policy/risk.js';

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

describe('mayHaveChanged', () => {
  const call = { effect: 'write', sent: 1, code: 'timeout', status: null };

  it('is true for a change whose answer never came, was a server error or could not be read', () => {
    expect(mayHaveChanged(call)).toBe(true);
    expect(mayHaveChanged({ ...call, effect: undefined })).toBe(true);
    expect(mayHaveChanged({ ...call, code: 'upstream_error', status: 502 })).toBe(true);
    expect(mayHaveChanged({ ...call, code: 'too_large', status: 200 })).toBe(true);
  });

  it('is false for a read, for a call that never left and for a clear refusal', () => {
    expect(mayHaveChanged({ ...call, effect: 'read' })).toBe(false);
    expect(mayHaveChanged({ ...call, sent: 0 })).toBe(false);
    expect(mayHaveChanged({ ...call, code: 'conflict', status: 409 })).toBe(false);
  });
});
