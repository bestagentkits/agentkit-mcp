import { describe, expect, it } from 'vitest';
import { quotedPaths } from '../../src/swarm/shared-files.js';
import { QUOTED_ISSUE } from '../../src/swarm/team.js';

const quoting = (text: string) => quotedPaths(`Do it${QUOTED_ISSUE}#1:\n> ${text}`);

describe('files that a quoted issue names', () => {
  it('are found however they are written', () => {
    expect(
      quoting(
        'Change ./src/a.ts, /src/b.ts and ../lib/x.ts, then .github/workflows/ci.yml, .eslintrc.json and ' +
          '(app/[slug]/page.tsx). See [README.md] and `[id].vue`.',
      ),
    ).toEqual([
      'src/a.ts',
      'src/b.ts',
      'lib/x.ts',
      '.github/workflows/ci.yml',
      '.eslintrc.json',
      'app/[slug]/page.tsx',
      'README.md',
      '[id].vue',
    ]);
  });

  it('are not made of other words, addresses or long text', () => {
    expect(quoting('Node.js, the .d.ts files, a.ts/b, https://host.test/a.ts and main.tsz')).toEqual([]);
    const started = Date.now();
    expect(quoting(`${'.'.repeat(100_000)}x ${'a/'.repeat(100_000)} ${'../'.repeat(100_000)}`)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
