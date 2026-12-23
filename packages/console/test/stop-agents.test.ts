import { describe, expect, it } from 'vitest';
import { endedLabel } from '../src/app/pages/stop-agents.js';

describe('stop of every agent', () => {
  it('says what it ended in plain words', () => {
    expect(endedLabel({ tasks: 0, swarmRuns: 0 })).toBe('Nothing was running in the background.');
    expect(endedLabel({ tasks: 1, swarmRuns: 0 })).toBe('Told to end: 1 background task.');
    expect(endedLabel({ tasks: 3, swarmRuns: 1 })).toBe('Told to end: 3 background tasks and 1 Swarm run.');
    expect(endedLabel({ tasks: 0, swarmRuns: 2 })).toBe('Told to end: 2 Swarm runs.');
  });
});
