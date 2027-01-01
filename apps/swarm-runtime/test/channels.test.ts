import { describe, expect, it } from 'vitest';
import { pauseMs } from '../src/channels.js';

describe('the pause between looks at a channel', () => {
  it('ends short of the deadline so a short wait looks once more, and never exceeds a second', () => {
    expect(pauseMs(30_000)).toBe(1_000);
    expect(pauseMs(500)).toBe(400);
    expect(pauseMs(100)).toBe(80);
    expect(pauseMs(15)).toBe(15);
  });
});
