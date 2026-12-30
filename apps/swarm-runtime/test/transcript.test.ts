import { describe, expect, it } from 'vitest';
import { recordsTranscript, wholeWords } from '../src/transcript.js';

describe('a reply that is still written', () => {
  it('holds back only the last run of printable ASCII', () => {
    expect(wholeWords('Looking at the cod')).toBe('Looking at the ');
    expect(wholeWords('我们正在查看代码')).toBe('我们正在查看代码');
    expect(wholeWords(`密钥gh${'p'}_abc`)).toBe('密钥');
    expect(wholeWords('word')).toBe('');
  });

  it('is not recorded where the variable of the gateway turns it off', () => {
    expect(recordsTranscript({})).toBe(true);
    expect(recordsTranscript({ SWARM_TRANSCRIPT_ENABLED: 'true' })).toBe(true);
    for (const off of ['false', ' FALSE ', '0'])
      expect(recordsTranscript({ SWARM_TRANSCRIPT_ENABLED: off })).toBe(false);
  });
});
