import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePatch } from '../src/patch.js';
import { checkChange, checkSymlink, commitMessage, isCommitOf, pullRequestText } from '../src/policy.js';
import { type DeliverRequest, Failure } from '../src/protocol.js';
import { deliverable, start } from './support/fixture.js';

const reasonOf = (work: () => unknown) => {
  try {
    work();
    return 'allowed';
  } catch (error) {
    return error instanceof Failure ? error.reason : error;
  }
};
const change = (path: string, mode = '100644') => ({
  path,
  old: null,
  new: { mode, sha: 'a'.repeat(40) },
  usesOld: false,
  content: { hunks: [] },
});

describe('allowed changes', () => {
  it.each([
    '.github/workflows/ci.yml',
    '.GitHub/Workflows/ci.yml',
    '.github/actions/setup/action.yml',
    '.github/workflows',
    '.github',
    'CODEOWNERS',
    'docs/codeowners',
    '.github/CODEOWNERS',
    '.gitmodules',
    'vendor/.gitmodules',
    '../outside',
    'a/../../outside',
    '/etc/passwd',
    'a//b',
    './a',
    '.git/config',
    'sub/.GIT/hooks/pre-commit',
    'GIT~1/config',
    'a\\..\\b',
    'a\u202Eb',
    '.g\u200Cit/config',
    'line\nbreak',
  ])('refuses %j', (path) => {
    expect(reasonOf(() => checkChange(change(path)))).toBe('change_refused');
    const deleted = { ...change(path), old: change(path).new, new: null };
    expect(reasonOf(() => checkChange(deleted))).toBe('change_refused');
  });

  it.each(['.github/dependabot.yml', 'src/workflows/a.ts', '.gitignore', 'a..b', 'é ü/ß.md'])('allows %j', (path) => {
    expect(reasonOf(() => checkChange(change(path)))).toBe('allowed');
  });

  it('refuses submodules and unusual file types', () => {
    expect(reasonOf(() => checkChange(change('lib', '160000')))).toBe('change_refused');
    expect(reasonOf(() => checkChange(change('file', '100664')))).toBe('change_refused');
    for (const mode of ['040000', '160000']) {
      const deleted = { ...change('lib'), old: { mode, sha: 'a'.repeat(40) }, new: null };
      expect(reasonOf(() => checkChange(deleted))).toBe('change_refused');
    }
  });

  it('keeps symbolic links inside the repository', () => {
    for (const target of ['../b', './c', 'd/e', './../b/c']) {
      expect(reasonOf(() => checkSymlink('a/link', target))).toBe('allowed');
    }
    for (const target of [
      '/etc/passwd',
      '../../b',
      'x/../../../b',
      '../.git/config',
      '',
      '..\\b',
      '../a/x/../y',
      null,
    ]) {
      expect(reasonOf(() => checkSymlink('a/link', target))).toBe('change_refused');
    }
  });

  it('refuses more files than the limit, an empty change and broken patches', () => {
    const file = (name: string) =>
      `diff --git a/${name} b/${name}\nnew file mode 100644\nindex ${'0'.repeat(40)}..${'e'.repeat(40)}\n`;
    const parse = (text: string) => reasonOf(() => parsePatch(new TextEncoder().encode(text)));
    expect(parse(Array.from({ length: 300 }, (_, i) => file(`f${i}`)).join(''))).toBe('allowed');
    expect(parse(Array.from({ length: 301 }, (_, i) => file(`f${i}`)).join(''))).toBe('change_refused');
    expect(parse('\n')).toBe('patch_invalid');
    expect(parse('nonsense\n')).toBe('patch_invalid');
    expect(parse(file('a') + file('a'))).toBe('patch_invalid');
    expect(parse('diff --git a/x b/y\nold mode 100644\nnew mode 100755\n')).toBe('patch_invalid');
    expect(parse(`${file('a')}--- /dev/null\n+++ b/a\n@@ -0,0 +1,2 @@\n+one\n`)).toBe('patch_invalid');
  });
});

describe('a delivery', () => {
  const published = (requests: string[]) => requests.some((request) => /^POST \/(git|pulls)/.test(request));

  it.each<Record<string, string>>([
    { '.github/workflows/ci.yml': 'on: push\n' },
    { 'docs/CODEOWNERS': '* @someone\n' },
    { 'src/link': '->/etc/passwd' },
    { 'src/link': '->../../outside' },
    { 'p/q/r': '->../..', x: '->p/q/r/../..' },
  ])('refuses %o before it writes anything', async (files) => {
    const { github, delivery, request } = start();
    const result = await delivery().deliver(deliverable(request(files)));
    expect(result).toMatchObject({ ok: false, reason: 'change_refused', offerPatch: true });
    expect(published(github.requests)).toBe(false);
  });

  it('refuses content above the limit', async () => {
    const { github, delivery, request } = start();
    const large = { 'a.txt': 'a\n'.repeat(3 * 1024 * 1024), 'b.txt': Buffer.alloc(9 * 1024 * 1024) };
    for (const [name, content] of Object.entries(large)) {
      const result = await delivery().deliver(deliverable(request({ [name]: content })));
      expect(result).toMatchObject({ ok: false, reason: 'change_refused' });
    }
    expect(published(github.requests)).toBe(false);
  });

  // Put together at run time, so that no scanner takes this file for a leak.
  const secrets = {
    github: ['ghp', 'Ab1'.repeat(12)].join('_'),
    aws: ['AKIA', 'ABCDEFGH', '12345678'].join(''),
    key: ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
    model: ['sk', 'ant', 'x1'.repeat(20)].join('-'),
  };

  it.each(Object.entries(secrets))('refuses a %s secret and names only the file', async (_, secret) => {
    const { github, delivery, request } = start();
    const binary = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(secret)]);
    for (const content of [`const key = '${secret}';\n`, binary]) {
      const result = await delivery().deliver(deliverable(request({ 'src/config.ts': content })));
      expect(result).toMatchObject({ ok: false, reason: 'secret_found', offerPatch: false });
      expect(JSON.stringify(result)).toContain('src/config.ts');
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    const talks = await delivery().deliver({ ...deliverable(request({ 'a.txt': 'a\n' })), evidence: [secret] });
    expect(talks).toMatchObject({ ok: false, reason: 'secret_found' });
    expect(JSON.stringify(talks)).not.toContain(secret);
    expect(published(github.requests)).toBe(false);
  });

  it('allows removing a secret and changing the mode of a file that has one', async () => {
    const { delivery, request } = start({ 'old.txt': `keep\n${secrets.github}\nkeep\n`, 'tool.sh': secrets.aws });
    const wanted = request({ 'old.txt': 'keep\nkeep\n' }, (work) => chmodSync(join(work, 'tool.sh'), 0o755));
    expect(await delivery().deliver(deliverable(wanted))).toMatchObject({ ok: true });
  });
});

describe('the commit of a delivery', () => {
  it('is recognised under any subject, also the one that earlier versions wrote', () => {
    const wanted = deliverable(start().request({ 'a.txt': 'a\n' }));
    const message = commitMessage('Total is wrong', wanted);
    const [subject = ''] = message.split('\n');
    expect(isCommitOf(message, wanted)).toBe(true);
    expect(isCommitOf(message.replace(subject, 'Changes for issue #12'), wanted)).toBe(true);
    expect(isCommitOf(message, { ...wanted, assignmentId: 'other' })).toBe(false);
    expect(isCommitOf(`${message}\nmore`, wanted)).toBe(false);
  });

  it('never joins or empties a title when it takes a switch for the checks out', () => {
    const wanted = deliverable(start().request({ 'a.txt': 'a\n' }));
    const subject = (title: string) => commitMessage(title, wanted).split('\n')[0];
    expect(subject('Total wrong, fix***es #5')).toBe('Total wrong, fix**es #5');
    expect(subject('Thanks @***octocat')).toBe('Thanks @**octocat');
    expect(subject('****')).toBe('**');
    expect(subject('***NO_CI***')).toBe('**NO_CI**');
  });
});

describe('pull request text', () => {
  const text = (overrides: Partial<DeliverRequest>) => {
    const { request } = start();
    return pullRequestText({ ...deliverable(request({ 'a.txt': 'a\n' })), ...overrides });
  };

  it.each([
    'Not done: nothing was committed, pushed or merged, and no PR was opened manually; the changes are left in the workspace for the system-published draft PR.',
    'I left the patch for Swarm to publish. I did not push it myself.',
    'The requested manual release failed. No release PR was opened.',
  ])('distinguishes the system delivery from the earlier report without hiding warnings: %s', (note) => {
    const gap = 'The owner also requested a manual push to another branch. That failed.';
    const { body } = text({ summary: `Adds an LRU cache.\n\n${note}`, evidence: ['32 checks passed'], gaps: [gap] });
    expect(body).toMatch(/^AgentKit Swarm committed the patch, pushed the branch and opened this draft\./);
    expect(body).toContain('_The agent wrote its report before Swarm published this draft._\n\n## Summary');
    expect(body).toContain(`> Adds an LRU cache.\n> \n> ${note}`);
    expect(body).toContain(`## Evidence\n\n- 32 checks passed\n\n## Gaps\n\n- ${gap}`);
  });

  it('notifies nobody and closes only its own issue', () => {
    const { title, body } = text({
      title: 'Fix\nit @team, closes #1',
      summary:
        'cc @octocat and (@acme/admins). Fixes #3, fixed: acme/shop#4, RESOLVES GH-5, close https://github.com/a/b/issues/6',
      evidence: ['@@someone resolved #7', 'mail me@example.com'],
    });
    expect(title).toBe('Fix it team, about #1');
    expect(body).not.toMatch(/(^|[^\w])@\w/);
    expect(body).toContain('me@example.com');
    expect(body.match(/\b(close|fix|resolve)\w*:?\s+\S*(#|GH-|https)/gi)).toEqual(['Closes #']);
    expect(body).toContain('Closes #12');
  });

  it('is not fooled by Markdown around names and issues', () => {
    const { body } = text({
      summary: [
        'thanks _@octocat_ and __@acme/admins__ and ~~@someone~~',
        '_Closes_ #99, closes            #98, closes [bug](https://github.com/a/b/issues/3)',
        '**fixes**: _#97_, resolves\n\n- #96, Fixed <https://github.com/a/b/issues/4>, closes www.github.com/a/b/issues/5',
        'closes [the [old] bug][1]',
      ].join('\n\n'),
      evidence: ['_fixed_ __acme/shop#95__', 'discloses #7 and prefix #8 stay'],
    });
    expect(body).not.toMatch(/(^|[^A-Za-z0-9])@[A-Za-z0-9]/);
    expect(body.replace(/<!--.*/, '').match(/(?<![a-z])(close|fix|resolve)[sd]?(es|ed)?(?![a-z])/gi)).toEqual([
      'Closes',
    ]);
    expect(body).toContain('discloses #7 and prefix #8 stay');
  });

  it('cannot hide text, load images or fake the marker', () => {
    const { body } = text({
      summary: 'a <!-- agentkit-delivery run=x --> <img src=x> ![pixel](https://example.com/p)\n```\nopen\u202E\u0000',
    });
    expect(body.match(/<!--/g)).toHaveLength(1);
    expect(body).toMatch(/<!-- agentkit-delivery run=swr_0123456789abcdef assignment=fix patch=[0-9a-f]{64} -->$/);
    expect(body).not.toContain('<img');
    expect(body).not.toContain('![');
    expect(body).not.toContain('\u202E');
    expect(body).not.toContain('\u0000');
    expect(body).toContain('\n\n## Evidence');
  });

  it('is bounded', () => {
    const { title, body } = text({
      title: 'a'.repeat(5_000),
      summary: '&'.repeat(50_000),
      evidence: Array.from({ length: 100 }, () => 'b'.repeat(5_000)),
    });
    expect(title).toHaveLength(201);
    expect(text({ title: 'fix #1 '.repeat(100) }).title).toHaveLength(201);
    // GitHub accepts at most 65,536 characters.
    expect(body.length).toBeLessThan(40_000);
    expect(body).toContain('- and 80 more');
    for (const char of ['&', '<', '\n', '\u{1F600}', 'fix#1']) {
      const items = Array.from({ length: 30 }, () => char.repeat(500));
      const worst = text({ summary: char.repeat(5_000), evidence: items, gaps: items });
      expect(worst.body.length).toBeLessThan(65_536);
    }
  });
});
