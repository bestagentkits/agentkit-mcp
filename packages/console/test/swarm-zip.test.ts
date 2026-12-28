import { describe, expect, it } from 'vitest';
import type { SwarmFile } from '../src/app/swarm.js';
import { outputZip, readyOutputs } from '../src/app/swarm-zip.js';

const item = (artifactId: string, more: Partial<SwarmFile> = {}): SwarmFile => ({
  direction: 'output',
  kind: 'file',
  state: 'ready',
  name: '../report.md',
  assignmentId: 'first',
  artifactId,
  bytes: 3,
  mediaType: 'text/markdown',
  sha256: '',
  version: 1,
  expiresAt: null,
  reason: null,
  ...more,
});
const files = readyOutputs([
  item('a'),
  item('b'),
  item('c', { direction: 'input' }),
  item('d', { state: 'quarantined' }),
  item('e', { state: 'refused' }),
  item('f', { state: 'deleted' }),
  item('g', { artifactId: null }),
]);
const content = () => new Uint8Array([97, 98, 99]).buffer;

describe('the ZIP made in the browser', () => {
  it('reads only available outputs, separately, and uses distinct flat names', async () => {
    const reads: string[] = [];
    const archive = await outputZip(
      files,
      async (id) => {
        reads.push(id);
        return content();
      },
      new AbortController().signal,
    );
    expect(reads).toEqual(['a', 'b']);
    const bytes = new Uint8Array(await archive.arrayBuffer());
    expect(Array.from(bytes.slice(0, 4))).toEqual([80, 75, 3, 4]);
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain('1-__report.md');
    expect(text).toContain('2-__report.md');
    expect(text).not.toContain('../');
    expect(text.match(/abc/g)).toHaveLength(2);
  });
  it.each(['revoked', 'partial', 'expired', 'cancelled'])(
    'discards everything if %s during the download',
    async (why) => {
      const controller = new AbortController();
      const batch = structuredClone(files);
      const read = async (id: string) => {
        if (id === 'b') {
          if (why === 'revoked') throw new Error('Signed out');
          if (why === 'partial') return new ArrayBuffer(1);
          if (why === 'expired' && batch[0]) batch[0].expiresAt = 1;
          if (why === 'cancelled') controller.abort();
        }
        return content();
      };
      await expect(outputZip(batch, read, controller.signal)).rejects.toThrow();
    },
  );
});
