import { describe, expect, it } from 'vitest';
import { readZip } from '../../core/src/skills/upload-archive.js';
import { archiveOf, toItems } from '../src/app/skill-files.js';

const picked = (path: string, text = 'x') => ({ path, file: new File([text], path.split('/').at(-1) ?? path) });

describe('picked files', () => {
  it('keeps archives as they are and zips each folder without its noise', async () => {
    const { items, ignored } = toItems([
      picked('a.skill'),
      picked('notes.txt'),
      picked('alpha/SKILL.md', 'héllo'),
      picked('alpha/references/tài-liệu.md'),
      picked('alpha/node_modules/x/index.js'),
      picked('alpha/.DS_Store'),
    ]);
    expect(items.map((item) => item.label)).toEqual(['a.skill', 'alpha']);
    expect(ignored).toEqual(['notes.txt']);
    // What the browser builds is what the gateway reads.
    const zip = await archiveOf(items[1] as (typeof items)[number]);
    const files = await readZip(new Uint8Array(await zip.arrayBuffer()), {
      maxFiles: 10,
      maxFileBytes: 100,
      maxTotalBytes: 100,
    });
    expect(files.map((f) => f.path)).toEqual(['alpha/SKILL.md', 'alpha/references/tài-liệu.md']);
    expect(new TextDecoder().decode(files[0]?.bytes)).toBe('héllo');
  });
});
