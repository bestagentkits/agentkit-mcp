import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RepositoryTargetSchema } from '@agentkit-mcp/swarm';
import { describe, expect, it, vi } from 'vitest';
import { GitHubConnection } from '../src/connection.js';
import { GitHub } from '../src/github.js';
import { type DeliverRequest, FAILURE_REASONS } from '../src/protocol.js';
import { APP_ID, INSTALLATION, REPOSITORY_ID, write } from './support/fake-github.js';
import { BRANCH, deliverable, forged, identity, PKCS1, start } from './support/fixture.js';

const FIX = { 'src/total.ts': 'export const total = (a, b) => a + b;\n' };
const limited = (headers: Record<string, string>) => () =>
  Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers });

describe('resolve', () => {
  const question = { installationId: INSTALLATION, repository: 'Acme/shop', issue: 12, baseBranch: null };

  it('fills in the target from what GitHub says', async () => {
    const { github, delivery } = start();
    expect(await delivery().resolve(question)).toEqual({
      ok: true,
      issue: { title: 'Total is wrong', body: 'It adds twice.', truncated: false },
      target: {
        provider: 'github',
        repositoryId: REPOSITORY_ID,
        repository: 'acme/shop',
        issue: 12,
        baseBranch: 'main',
        baseSha: github.baseSha,
      },
    });
    expect(github.requests.some((request) => request.startsWith('POST /git'))).toBe(false);
  });

  it('cuts long issue text and says so', async () => {
    const { github, delivery } = start();
    github.issues.set(12, { title: 'Long', body: 'x'.repeat(20_000), state: 'open' });
    const result = await delivery().resolve(question);
    expect(result).toMatchObject({ ok: true, issue: { body: 'x'.repeat(16_000), truncated: true } });
  });

  it.each([
    ['installation_revoked', { installed: false }],
    ['installation_suspended', { suspended: true }],
    ['repository_not_selected', { selected: false }],
    ['permission_missing', { permissions: { contents: 'read', pull_requests: 'write' } }],
  ] as const)('reports %s', async (reason, state) => {
    const { github, delivery } = start();
    Object.assign(github, state);
    expect(await delivery().resolve(question)).toMatchObject({ ok: false, reason });
  });

  it.each([
    '.',
    '..',
    '../heads/main',
    'a/../main',
    '../../../issues/12',
    'a/./b',
    '.hidden',
    'a.lock',
    'a//b',
    '/a',
    'a/',
    'a b',
  ])('asks GitHub nothing about the branch name %j', async (baseBranch) => {
    const { github, delivery } = start();
    const connection = new GitHubConnection(new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send));
    const refused = { ok: false, reason: 'invalid_request', error: { message: expect.stringContaining('baseBranch') } };
    expect(await delivery().resolve({ ...question, baseBranch })).toMatchObject(refused);
    const { repository, issue } = question;
    expect(await connection.resolve({ userId: 501, repository, issue, baseBranch })).toMatchObject(refused);
    expect(github.requests).toEqual([]);
  });

  it('takes the branch names git takes, and no other', () => {
    const names = [
      ...[
        'main',
        'feature/a-b_c.d',
        'release/1.2.x',
        'sửa-lỗi',
        'fix/日本',
        'a@b',
        '@a',
        'a{b}',
        'a%2e%2e/b',
        '#1',
        'a.lock.b',
      ],
      ...['.', '..', 'a/..', 'a/.b', '.a', 'a.', 'a..b', 'a.lock', 'a.lock/b', '/a', 'a/', 'a//b', '@', 'a@{b', '-a'],
      ...['a b', 'a\tb', 'a\nb', 'a\u007fb', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'HEAD'],
    ];
    for (const name of names) {
      const git = spawnSync('git', ['check-ref-format', '--branch', name]).status === 0;
      expect([name, RepositoryTargetSchema.shape.baseBranch.safeParse(name).success]).toEqual([name, git]);
    }
    // Half of a character pair, which no address can carry.
    expect(RepositoryTargetSchema.shape.baseBranch.safeParse('a\ud800').success).toBe(false);
  });

  it.each([
    ['issue_missing', { issue: 99 }],
    ['issue_missing', { issue: 13 }],
    ['issue_closed', { issue: 14 }],
    ['base_missing', { baseBranch: 'nowhere' }],
    ['installation_revoked', { installationId: 78 }],
    ['repository_not_selected', { repository: 'other/shop' }],
    ['invalid_request', { repository: 'shop' }],
  ])('reports %s for %o', async (reason, change) => {
    const { github, delivery } = start();
    github.issues.set(13, { title: 'A pull request', body: null, state: 'open', pull_request: {} });
    github.issues.set(14, { title: 'Done', body: null, state: 'closed' });
    expect(await delivery().resolve({ ...question, ...change })).toMatchObject({ ok: false, reason });
  });
});

describe('deliver', () => {
  it('publishes exactly the saved change as one commit in one draft', async () => {
    const { github, delivery, request } = start();
    const wanted = request(
      {
        ...FIX,
        'src/a b/é.txt': 'one\n2\nthree\n',
        'src/new/deep/file.ts': 'export const x = 1;\n',
        'src/no-newline.txt': 'end',
        'src/empty.txt': '',
        'src/link': '->total.ts',
        'image.bin': randomBytes(5000),
        'logo.bin': Buffer.concat([Buffer.from(github.show('main:README.md')), Buffer.alloc(2000, 7)]),
      },
      (work) => {
        rmSync(join(work, 'src/old.ts'));
        chmodSync(join(work, 'bin/run.sh'), 0o755);
      },
    );
    const result = await delivery().deliver(deliverable(wanted));
    expect(result).toMatchObject({
      ok: true,
      created: true,
      pullRequest: {
        number: 100,
        url: 'https://github.com/acme/shop/pull/100',
        state: 'open',
        draft: true,
        branch: BRANCH,
      },
    });
    expect(github.tree(BRANCH)).toBe(wanted.tree);
    expect(github.show('-s', '--format=%P', BRANCH)).toBe(github.baseSha);
    expect(github.branches()).toEqual([BRANCH, 'main']);
    expect(github.pulls).toHaveLength(1);
    expect(github.pulls[0]).toMatchObject({ draft: true, base: 'main', head: BRANCH, title: 'Total is wrong' });
    expect(github.pulls[0]?.body.replace(wanted.patchSha256, '<sha256>')).toMatchInlineSnapshot(`
      "AgentKit Swarm committed the patch, pushed the branch and opened this draft. Review the changes before merging.

      Closes #12

      _The agent wrote its report before Swarm published this draft._

      ## Summary

      > The total added the first number twice.

      ## Evidence

      - npm test: passed

      ## Gaps

      - Not tried in a browser

      ## Cost

      $0.0123

      <!-- agentkit-delivery run=swr_0123456789abcdef assignment=fix patch=<sha256> -->"
    `);
  });

  it('applies a small edit of a large binary file, which the patch holds as a delta', async () => {
    const large = randomBytes(200_000);
    const { github, delivery, request } = start({ 'large.bin': large });
    const edited = Buffer.concat([large.subarray(0, 90_000), Buffer.from([1, 2, 3]), large.subarray(90_010)]);
    const wanted = request({ 'large.bin': edited });
    expect(Buffer.from(wanted.patch).toString('latin1')).toMatch(/^delta /m);
    expect(await delivery().deliver(deliverable(wanted))).toMatchObject({ ok: true });
    expect(github.tree(BRANCH)).toBe(wanted.tree);
  });

  it('handles a file becoming a folder, a link and the reverse, and many hunks', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i}\n`);
    const { github, delivery, request } = start({
      'thing.txt': 'file\n',
      'folder/a.txt': 'a\n',
      'was-file.txt': 'x\n',
      'was-link': '->README.md',
      'long.txt': lines.join(''),
      'folder.txt': 'sorts next to the folder\n',
    });
    const edited = lines.flatMap((line, i) => (i % 50 === 3 ? [] : i % 70 === 9 ? [line, 'added\n'] : [line]));
    const wanted = request({ 'long.txt': edited.join('') }, (work) => {
      rmSync(join(work, 'thing.txt'));
      rmSync(join(work, 'folder'), { recursive: true });
      renameSync(join(work, 'README.md'), join(work, 'folder'));
    });
    const more = request({ 'was-file.txt': '->folder.txt', 'was-link': 'file\n' }, (work) => {
      rmSync(join(work, 'thing.txt'));
      write(work, { 'thing.txt/inside.txt': 'now a folder\n' });
    });
    for (const [assignmentId, change] of Object.entries({ one: wanted, two: more })) {
      const result = await delivery().deliver({ ...deliverable(change), assignmentId });
      expect(result).toMatchObject({ ok: true });
      expect(github.tree(`agentkit/${change.runId}-${assignmentId}`)).toBe(change.tree);
    }
  });

  it('uses tokens for one repository with the least permissions, and confirms the grant before every write', async () => {
    const { github, delivery, request } = start();
    await delivery().deliver(deliverable(request({ ...FIX, 'new.bin': randomBytes(100) })));
    expect(github.issuedTokens.map(({ repositories, permissions }) => [repositories, permissions])).toEqual([
      [REPOSITORY_ID, { contents: 'read', issues: 'read', pull_requests: 'read' }],
      [REPOSITORY_ID, { contents: 'write' }],
      [REPOSITORY_ID, { contents: 'read', pull_requests: 'write' }],
    ]);
    const writes = github.requests.flatMap((request, at) => (/^POST \/(git|pulls)/.test(request) ? [at] : []));
    expect(writes.map((at) => github.requests[at])).toEqual([
      'POST /git/blobs',
      'POST /git/trees',
      'POST /git/commits',
      'POST /git/refs',
      'POST /pulls',
    ]);
    for (const at of writes) {
      // Before a write that others can see, the person is asked about as well.
      const before = github.requests
        .slice(0, at)
        .filter((request) => !/\/access_tokens$|^GET \/(user|collaborators)\//.test(request));
      expect(before.slice(-2)).toEqual([`GET /app/installations/${INSTALLATION}`, 'GET /installation/repositories']);
    }
  });

  it('continues on a base branch that moved on, but not on one that lost the commit', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    github.advanceBase();
    expect(await delivery().deliver(wanted)).toMatchObject({ ok: true });

    const other = start();
    const lost = deliverable(other.request(FIX));
    other.github.rewriteBase();
    expect(await other.delivery().deliver(lost)).toMatchObject({ ok: false, reason: 'base_moved', offerPatch: true });
    expect(other.github.branches()).toEqual(['main']);
  });

  it('gives every assignment id its own branch', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    for (const assignmentId of ['a.b', 'a:b', 'a-b', 'x..lock']) {
      expect(await delivery().deliver({ ...wanted, assignmentId })).toMatchObject({ ok: true, created: true });
    }
    expect(github.branches()).toHaveLength(5);
  });

  it('publishes nothing when the issue was closed or the patch is not the reviewed one', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    const damaged = wanted.patch.slice();
    damaged[damaged.length - 3] = 88;
    const failures: [string, Partial<DeliverRequest>][] = [
      ['patch_invalid', { patch: damaged }],
      ['patch_invalid', { patchSha256: 'f'.repeat(64) }],
      ['issue_missing', { target: { ...wanted.target, issue: 40 } }],
      ['base_moved', { target: { ...wanted.target, baseSha: 'a'.repeat(40) } }],
      ['invalid_request', { runId: '../main' }],
    ];
    for (const [reason, change] of failures) {
      expect(await delivery().deliver({ ...wanted, ...change })).toMatchObject({ ok: false, reason });
    }
    github.issues.set(12, { title: 'Done', body: null, state: 'closed' });
    expect(await delivery().deliver(wanted)).toMatchObject({ reason: 'issue_closed', offerPatch: true });
    expect(github.requests.some((request) => request.startsWith('POST /git'))).toBe(false);
  });

  it('refuses a patch whose content does not match the object ids in it', async () => {
    const { github, delivery, request } = start();
    const { patch, ...wanted } = deliverable(request(FIX));
    const text = Buffer.from(patch).toString().replace('a + b', 'a - b');
    const forged = new Uint8Array(Buffer.from(text));
    const patchSha256 = Buffer.from(await crypto.subtle.digest('SHA-256', forged)).toString('hex');
    const result = await delivery().deliver({ ...wanted, patch: forged, patchSha256 });
    expect(result).toMatchObject({ ok: false, reason: 'patch_invalid' });
    expect(github.requests.some((request) => request.startsWith('POST /git'))).toBe(false);
  });
});

describe('a patch that shows something else than it publishes', () => {
  const OLD = 'a\nconst admin = false;\nc\n';
  const TOKEN = ['ghp', 'Ab1'.repeat(12)].join('_');
  const header = 'diff --git a/x.ts b/x.ts\n';
  const files = '--- a/x.ts\n+++ b/x.ts\n';
  type Ids = (old: string, next: string) => string;

  /** `forge` gets the true ids, so only the text of the patch can give it away. */
  async function attempt(forge: (index: Ids) => string, old = OLD) {
    const { github, delivery } = start({ 'x.ts': old });
    const index: Ids = (from, to) => `index ${github.blobSha(from)}..${github.blobSha(to)}`;
    const result = await delivery().deliver(forged(github, forge(index)));
    if (!result.ok) expect(github.requests.some((request) => request.startsWith('POST /git'))).toBe(false);
    return result;
  }

  it('is accepted by the same helper when it is honest', async () => {
    const next = 'a\nconst admin = false;\nC\n';
    const patch = (index: Ids) =>
      `${header}${index(OLD, next)} 100644\n${files}@@ -1,3 +1,3 @@\n a\n const admin = false;\n-c\n+C\n`;
    expect(await attempt(patch)).toMatchObject({ ok: true });
  });

  it.each([
    ['context', 'const admin = true;'],
    ['a secret in the context', `const admin = true; // ${TOKEN}`],
  ])('is refused: %s', async (_, line) => {
    const patch = (index: Ids) =>
      `${header}${index(OLD, `a\n${line}\nC\n`)} 100644\n${files}@@ -1,3 +1,3 @@\n a\n ${line}\n-c\n+C\n`;
    expect(await attempt(patch)).toMatchObject({ ok: false, reason: 'patch_invalid' });
  });

  const hunk = '@@ -1,3 +1,3 @@\n a\n const admin = false;\n-c\n+C\n';
  const next = 'a\nconst admin = false;\nC\n';
  it.each<[string, (index: Ids) => string]>([
    [
      'other removed lines',
      (index) =>
        `${header}${index(OLD, 'a\nX\nc\n')} 100644\n${files}@@ -1,3 +1,3 @@\n a\n-const admin = true;\n+X\n c\n`,
    ],
    [
      'other lines of a deleted file',
      (index) =>
        `${header}deleted file mode 100644\n${index(OLD, '').replace(/\w+$/, '0'.repeat(40))}\n--- a/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-harmless\n`,
    ],
    [
      'a deletion without its lines',
      (index) => `${header}deleted file mode 100644\n${index(OLD, '').replace(/\w+$/, '0'.repeat(40))}\n`,
    ],
    ['a content change without ids', () => `${header}old mode 100644\nnew mode 100755\n${files}${hunk}`],
    ['another file name', (index) => `${header}${index(OLD, next)} 100644\n--- a/x.ts\n+++ b/y.ts\n${hunk}`],
    [
      'an existing file as a new one',
      (index) =>
        `${header}new file mode 100644\n${index(OLD, 'new\n')} 100644\n--- /dev/null\n+++ b/x.ts\n@@ -0,0 +1 @@\n+new\n`,
    ],
    [
      'a mode change that does not happen',
      (index) => `${header}old mode 100644\nnew mode 100755\n${index(OLD, next)} 100644\n${files}${hunk}`,
    ],
    [
      'two lines that become one',
      (index) =>
        `${header}${index(OLD, `xa\n${OLD.slice(2)}`)} 100644\n${files}@@ -1 +1,2 @@\n+x\n\\ No newline at end of file\n a\n`,
    ],
    [
      'an added line that becomes one with the next line of the file',
      (index) => `${header}${index(OLD, `x${OLD}`)} 100644\n${files}@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n`,
    ],
  ])('is refused: %s', async (_, patch) => {
    expect(await attempt(patch)).toMatchObject({ ok: false, reason: 'patch_invalid' });
  });

  it('is refused when other text hides in the unused half of a binary change', async () => {
    const { github, delivery, request } = start();
    const real = Buffer.from(request({ 'logo.bin': randomBytes(100) }).patch).toString('latin1');
    const text = real.replace(/\n\n(literal|delta) (\d+)\n/, '\n\n$1 $2\ndiff --git a/x b/x\n+never published\n');
    expect(text).not.toBe(real);
    expect(await delivery().deliver(forged(github, text))).toMatchObject({ ok: false, reason: 'patch_invalid' });
  });

  it('is refused when it deletes a folder as if it were a file', async () => {
    const { github, delivery } = start({ 'docs/CODEOWNERS': '* @someone\n', 'docs/a.md': 'a\n' });
    const patch = `diff --git a/docs b/docs\ndeleted file mode 040000\nindex ${github.show('-s', '--format=%T', 'main')}..${'0'.repeat(40)}\n`;
    expect(await delivery().deliver(forged(github, patch))).toMatchObject({ ok: false, reason: 'change_refused' });
    expect(github.requests).toEqual([]);
  });

  it('is refused when only the mode turns a file into a symbolic link', async () => {
    const patch = () => `${header}old mode 100644\nnew mode 120000\n`;
    expect(await attempt(patch, '/etc/passwd')).toMatchObject({ ok: false, reason: 'patch_invalid' });
  });
});

it('reads patches of a workspace whose Git leaves out the space of empty lines', async () => {
  const { github, delivery, request } = start({ 'gaps.txt': 'a\n\nb\n\nc\n' });
  const wanted = request({ 'gaps.txt': 'a\n\nB\n\nc\n' }, (work) => {
    github.git(['-C', work, 'config', 'diff.suppressBlankEmpty', 'true']);
  });
  // Not every Git applies that setting to the patch it is asked for here, so write its form directly.
  const patch = new TextEncoder().encode(Buffer.from(wanted.patch).toString().replace(/^ $/gm, ''));
  const patchSha256 = Buffer.from(await crypto.subtle.digest('SHA-256', patch)).toString('hex');
  expect(Buffer.from(patch).toString()).toContain('\n a\n\n-b\n');
  expect(await delivery().deliver({ ...deliverable(wanted), patch, patchSha256 })).toMatchObject({ ok: true });
  expect(github.tree(BRANCH)).toBe(wanted.tree);
});

it('deletes text, binary, empty and linked files, also one that is too large to read', async () => {
  const { github, delivery, request } = start({
    'gone/empty.txt': '',
    'gone/link': '->../README.md',
    'gone/end.txt': 'no newline',
    // Zeros, because Git needs seconds to pack as many random bytes.
    'gone/large.bin': Buffer.alloc(20 * 1024 * 1024),
  });
  // Without the reverse content, which for most files of this size would be over the limit of a patch.
  const wanted = request({}, (work) => rmSync(join(work, 'gone'), { recursive: true }));
  const text = Buffer.from(wanted.patch).toString('latin1');
  const patch = text.replace(/\nliteral 20971520\n[\s\S]*?\n\n/, '\n');
  expect(patch.length).toBeLessThan(5_000);
  expect(await delivery().deliver(forged(github, patch))).toMatchObject({ ok: true });
  expect(github.tree(BRANCH)).toBe(wanted.tree);
});

describe('repeating a delivery', () => {
  it('finds its own work, also after the draft was merged or closed', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    const first = await delivery().deliver(wanted);
    expect(await delivery().deliver(wanted)).toEqual({ ...first, created: false });
    Object.assign(github.pulls[0] ?? {}, { state: 'closed', merged_at: '2026-12-20T00:00:00Z' });
    github.issues.set(12, { title: 'Done', body: null, state: 'closed' });
    expect(await delivery().deliver(wanted)).toMatchObject({ created: false, pullRequest: { state: 'merged' } });
    expect(github.pulls).toHaveLength(1);
  });

  it('is called like its issue, or as the caller says when it has none', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    github.issues.set(12, { title: 'Fix\nit @team, closes #1', body: null, state: 'open' });
    expect(await delivery().deliver(wanted)).toMatchObject({ created: true });
    const without = { ...wanted, assignmentId: 'issue-2', target: { ...wanted.target, issue: null } };
    expect(await delivery().deliver(without)).toMatchObject({ created: true });
    expect(github.pulls.map(({ title }) => title)).toEqual(['Fix it team, about #1', 'Add both numbers']);
    // A squash merge of one commit takes the name of the commit, not that of the pull request.
    expect(github.show('-s', '--format=%s', BRANCH)).toBe('Fix it team, about #1');
  });

  it('never switches the checks off through the name of an issue', async () => {
    const { github, delivery, request } = start();
    github.issues.set(12, { title: 'Total is wrong [skip ci] ***NO_CI***', body: null, state: 'open' });
    expect(await delivery().deliver(deliverable(request(FIX)))).toMatchObject({ created: true });
    expect(github.pulls[0]?.title).toBe('Total is wrong [skip ci] ***NO_CI***');
    expect(github.show('-s', '--format=%s', BRANCH)).toBe('Total is wrong (skip ci) **NO_CI**');
  });

  it('finds its own branch after the issue was renamed', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    await delivery().deliver(wanted);
    const head = github.show('-s', '--format=%H', BRANCH);
    github.pulls = [];
    github.issues.set(12, { title: 'Another name', body: null, state: 'open' });
    expect(await delivery().reconcile(identity(wanted))).toMatchObject({ ok: true, state: 'branch' });
    expect(await delivery().deliver(wanted)).toMatchObject({ created: true });
    expect(github.pulls).toMatchObject([{ title: 'Another name' }]);
    expect(github.show('-s', '--format=%H', BRANCH)).toBe(head);
  });

  it('leaves the branch alone when it holds something else', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    await delivery().deliver(wanted);
    const head = github.show('-s', '--format=%H', BRANCH);
    const other = deliverable(request({ 'src/total.ts': 'export const total = 0;\n' }));
    for (const work of [delivery().deliver(other), delivery().reconcile(identity(other))]) {
      expect(await work).toMatchObject({ ok: false, reason: 'delivery_conflict' });
    }
    github.pulls = [];
    expect(await delivery().deliver(other)).toMatchObject({ ok: false, reason: 'delivery_conflict' });
    expect(github.pulls).toEqual([]);
    expect(github.show('-s', '--format=%H', BRANCH)).toBe(head);
  });

  it('publishes once when the same delivery runs several times at once', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    const results = await Promise.all(Array.from({ length: 5 }, () => delivery().deliver(wanted)));
    expect(results.map((result) => result.ok && result.pullRequest.number)).toEqual([100, 100, 100, 100, 100]);
    expect(results.filter((result) => result.ok && result.created)).toHaveLength(1);
    expect(github.branches()).toEqual([BRANCH, 'main']);
    expect(github.pulls).toHaveLength(1);
  });

  it.each(['dropped', 'lost'] as const)(
    'recovers when any single request is %s',
    { timeout: 120_000 },
    async (kind) => {
      const { github, delivery, request } = start();
      const { tree, ...wanted } = request({ ...FIX, 'new.bin': randomBytes(100) });
      await delivery().deliver(wanted);
      const steps = github.requests.length;
      expect(steps).toBeGreaterThan(20);
      const reset = () => {
        github.fault = () => undefined;
        github.git(['-C', github.remote, 'update-ref', '-d', `refs/heads/${BRANCH}`]);
        github.pulls = [];
      };
      for (let step = 0; step < steps; step++) {
        reset();
        const offset = github.requests.length;
        github.fault = (_, index) => (index === offset + step ? kind : undefined);
        const first = await delivery().deliver(wanted);
        if (!first.ok) expect(['unavailable', 'outcome_unknown']).toContain(first.reason);
        const looked = await delivery().reconcile(identity(wanted));
        const published = github.pulls.length > 0 ? 'delivered' : github.branches().length > 1 ? 'branch' : 'nothing';
        expect(looked).toMatchObject({ ok: true, state: published });
        expect(await delivery().deliver(wanted)).toMatchObject({ ok: true, created: published !== 'delivered' });
        expect(github.pulls).toHaveLength(1);
        expect(github.tree(BRANCH)).toBe(tree);
      }
    },
  );

  it.each(['POST /git/refs', 'POST /pulls'])('reports an unknown outcome when %s never answers', async (label) => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    github.fault = (current) => (current === label ? 'dropped' : undefined);
    expect(await delivery().deliver(wanted)).toMatchObject({
      ok: false,
      reason: 'outcome_unknown',
      error: { code: 'outcome_unknown', retryable: false },
    });
  });

  it('finds a lost pull request at once, without a second call', async () => {
    const { github, delivery, request } = start();
    github.fault = (label) => (label === 'POST /pulls' || label === 'POST /git/refs' ? 'lost' : undefined);
    const result = await delivery().deliver(deliverable(request(FIX)));
    expect(result).toMatchObject({ ok: true, created: false, pullRequest: { number: 100 } });
  });
});

describe('losing access during a delivery', () => {
  const WRITES = ['POST /git/trees', 'POST /git/commits', 'POST /git/refs', 'POST /pulls'];
  const losses = [
    ['installation_revoked', { installed: false }],
    ['installation_suspended', { suspended: true }],
    ['repository_not_selected', { selected: false }],
  ] as const;

  it.each(losses)('stops before the next write: %s', { timeout: 60_000 }, async (reason, state) => {
    for (const [at, last] of WRITES.slice(0, -1).entries()) {
      const { github, delivery, request } = start();
      const wanted = deliverable(request(FIX));
      let lost = false;
      github.fault = (label) => {
        if (lost) Object.assign(github, state);
        lost ||= label === last;
        return undefined;
      };
      expect(await delivery().deliver(wanted)).toMatchObject({ ok: false, reason, offerPatch: true });
      expect(github.requests).not.toContain(WRITES[at + 1]);
      expect(github.pulls).toEqual([]);
    }
  });

  it('says that the patch is still there when GitHub denies the write', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    const denied = Response.json({ message: 'Resource not accessible by integration' }, { status: 403 });
    github.fault = (label) => (label === 'POST /git/refs' ? () => denied : undefined);
    expect(await delivery().deliver(wanted)).toEqual({
      ok: false,
      reason: 'permission_missing',
      retryAt: null,
      branch: null,
      offerPatch: true,
      error: {
        code: 'provider_denied',
        retryable: false,
        message: `${FAILURE_REASONS.permission_missing.message}. The saved patch can still be downloaded`,
      },
    });
    const rule = Response.json({ message: 'Repository rule violations found' }, { status: 422 });
    github.fault = (label) => (label === 'POST /git/refs' ? () => rule : undefined);
    expect(await delivery().deliver(wanted)).toMatchObject({ reason: 'refused', offerPatch: true });
  });
});

describe('losing the right to publish during a delivery', () => {
  const VISIBLE = ['POST /git/refs', 'POST /pulls'];
  const branchOn = (github: ReturnType<typeof start>['github']) =>
    github.branches().find((name) => name.startsWith('agentkit/')) ?? null;

  it.each(['the role', 'the account'])('stops before the next visible write without %s', async (what) => {
    for (const [at, after] of ['POST /git/commits', 'POST /git/refs'].entries()) {
      const { github, delivery, request } = start();
      const wanted = deliverable(request(FIX));
      github.fault = (label) => {
        if (label !== after) return undefined;
        if (what === 'the role') github.roles.set(501, 'read');
        else github.people.delete(501);
        return undefined;
      };
      const refused = { ok: false, reason: 'person_not_allowed', offerPatch: true };
      const answer = await delivery().deliver(wanted);
      expect(answer).toMatchObject({ ...refused, branch: branchOn(github) });
      expect(github.requests).not.toContain(VISIBLE[at]);
      // A branch that is there already does not get a pull request either.
      expect(await delivery().deliver(wanted)).toMatchObject(refused);
      expect(github.pulls).toEqual([]);
    }
  });

  it.each<[string, () => boolean]>([
    ['is stopped', () => false],
    [
      'is gone',
      () => {
        throw new Error('gone');
      },
    ],
  ])('stops before the next visible write when the caller %s', async (_, answer) => {
    for (const [at, label] of VISIBLE.entries()) {
      const { github, delivery, request } = start();
      const wanted = deliverable(request(FIX));
      let asked = 0;
      const mayPublish = () => (asked++ < at ? true : answer());
      expect(await delivery().deliver(wanted, mayPublish)).toMatchObject({ ok: false, reason: 'stopped' });
      expect(branchOn(github) === null).toBe(at === 0);
      expect(github.requests).not.toContain(label);
      expect(github.pulls).toEqual([]);
    }
  });

  it('still reports a pull request that is there already, and looks without asking for a person', async () => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    await delivery().deliver(wanted);
    github.roles.clear();
    const found = { ok: true, pullRequest: { number: 100 } };
    expect(await delivery().deliver(wanted, () => false)).toMatchObject(found);
    const before = github.requests.length;
    expect(await delivery().reconcile(identity(wanted))).toMatchObject(found);
    expect(github.requests.slice(before).join()).not.toMatch(/user|collaborators/);
  });
});

it('does not take an unreadable answer to an accepted pull request for a refusal', async () => {
  const { github, delivery, request } = start();
  github.fault = (label) => (label === 'POST /pulls' ? () => Response.json({}, { status: 201 }) : undefined);
  expect(await delivery().deliver(deliverable(request(FIX)))).toMatchObject({ ok: false, reason: 'outcome_unknown' });
});

describe('rate limits', () => {
  it.each([
    [{ 'retry-after': '90' }, 90_000],
    [{ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1798000120' }, 120_000],
    [{}, 60_000],
  ])('reports when to try again: %o', async (headers, wait) => {
    const { github, delivery, request } = start();
    const wanted = deliverable(request(FIX));
    vi.useFakeTimers({ now: 1_798_000_000_000, toFake: ['Date'] });
    try {
      for (const label of ['POST /git/trees', 'POST /pulls']) {
        github.fault = (current) => (current === label ? limited(headers) : undefined);
        expect(await delivery().deliver(wanted)).toMatchObject({
          ok: false,
          reason: 'rate_limited',
          retryAt: 1_798_000_000_000 + wait,
          error: { code: 'provider_rate_limited', retryable: true },
        });
      }
      github.fault = () => undefined;
      expect(await delivery().deliver(wanted)).toMatchObject({ ok: true, created: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('inspect', () => {
  async function delivered() {
    const { github, delivery, request } = start();
    await delivery().deliver(deliverable(request(FIX)));
    const inspect = (pullRequest = 100, more: { userId?: number; baseSha?: string } = {}) =>
      delivery().inspect({ installationId: INSTALLATION, repositoryId: REPOSITORY_ID, pullRequest, ...more });
    return { github, inspect };
  }
  const run = (name: string, conclusion: string | null) => ({
    name,
    status: conclusion ? 'completed' : 'in_progress',
    conclusion,
  });

  it('sums up checks and commit statuses', async () => {
    const { github, inspect } = await delivered();
    expect(await inspect()).toMatchObject({ ok: true, ci: 'none', checks: [], pullRequest: { number: 100 } });
    github.checkRuns = [run('test', 'success'), run('docs', 'skipped')];
    expect(await inspect()).toMatchObject({ ci: 'passed' });
    github.statuses = [{ context: 'deploy', state: 'pending' }];
    expect(await inspect()).toMatchObject({ ci: 'pending' });
    github.checkRuns.push(run('lint', 'timed_out'));
    expect(await inspect()).toMatchObject({ ci: 'failed', checks: [{ name: 'lint', outcome: 'failed' }, {}, {}, {}] });
  });

  it('marks what no change would fix: cancelled, held, stale, or failing on the base too', async () => {
    const { github, inspect } = await delivered();
    github.checkRuns = [
      run('test', 'failure'),
      run('lint', 'failure'),
      run('gone', 'cancelled'),
      run('held', 'action_required'),
      run('old', 'stale'),
    ];
    github.baseCheckRuns = [run('lint', 'failure'), run('test', 'success')];
    const seen = await inspect(100, { baseSha: github.baseSha });
    const unfixable = seen.ok && seen.checks.filter((check) => check.unfixable).map(({ name }) => name);
    expect(unfixable).toEqual(['lint', 'gone', 'held', 'old']);
  });

  it('reads no reports for a person who may no longer push', async () => {
    const { github, inspect } = await delivered();
    github.checkRuns = [run('test', 'failure')];
    github.roles.set(501, 'read');
    const before = github.requests.length;
    expect(await inspect(100, { userId: 501 })).toMatchObject({ ok: false, reason: 'person_not_allowed' });
    expect(github.requests.slice(before).join()).not.toContain('check-runs');
  });

  it('passes on no secret of a name or a report, also one that a cut would break', async () => {
    const { github, inspect } = await delivered();
    const secret = ['ghp', '_', 'a'.repeat(36)].join('');
    github.checkRuns = [
      { ...run(`${'n'.repeat(190)} ${secret}`, 'failure'), output: { summary: `${'x '.repeat(3990)}${secret}` } },
    ];
    const seen = await inspect();
    expect(seen.ok && seen.checks).toEqual([{ name: 'a check with a hidden name', outcome: 'failed' }]);
    expect(JSON.stringify(seen)).not.toContain('ghp');
  });

  it('never calls a list passed that it did not read completely', async () => {
    const { github, inspect } = await delivered();
    github.checkRuns = Array.from({ length: 150 }, (_, i) => run(`test ${i}`, 'success'));
    const result = await inspect();
    expect(result).toMatchObject({ ok: true, ci: 'unknown' });
    expect(result.ok && result.checks).toHaveLength(100);
  });

  it('shows only pull requests from its own branches', async () => {
    const { github, inspect } = await delivered();
    github.pulls.push({ ...(github.pulls[0] ?? expect.fail()), number: 200, head: 'main' });
    expect(await inspect(200)).toMatchObject({ ok: false, reason: 'pull_request_missing' });
    expect(await inspect(300)).toMatchObject({ ok: false, reason: 'pull_request_missing' });
  });
});

describe('update', () => {
  async function opened() {
    const { github, delivery, request } = start();
    const first = request(FIX);
    const sent = await delivery().deliver(deliverable(first));
    if (!sent.ok) throw new Error(sent.error.message);
    const next = (files: Record<string, string>, previous = first, head = sent.pullRequest.headSha) => {
      const fixed = request({ ...FIX, ...files });
      return {
        wanted: fixed,
        update: {
          ...deliverable(fixed),
          pullRequest: sent.pullRequest.number,
          openedPatchSha256: first.patchSha256,
          previousHead: head,
          previousPatchSha256: previous.patchSha256,
        },
      };
    };
    const { installationId, ...marker } = identity(first);
    const inspection = {
      installationId,
      repositoryId: first.target.repositoryId,
      userId: first.userId,
      pullRequest: sent.pullRequest.number,
      ci: { ...marker, headSha: sent.pullRequest.headSha },
    };
    return { github, delivery, next, head: sent.pullRequest.headSha, inspection };
  }

  it('checks CI only for the exact draft, without requesting reviews', async () => {
    const { github, delivery, inspection } = await opened();
    github.advanceBase();
    expect(await delivery().inspect(inspection)).toMatchObject({ ok: true });
    const { ci } = inspection;
    const before = github.requests.length;
    for (const change of [{ assignmentId: 'other' }, { patchSha256: 'f'.repeat(64) }, { headSha: 'a'.repeat(40) }]) {
      expect(await delivery().inspect({ ...inspection, ci: { ...ci, ...change } })).toMatchObject({
        ok: false,
        reason: 'pull_request_missing',
      });
    }
    expect(await delivery().inspect({ ...inspection, reviews: ci })).toMatchObject({ reason: 'invalid_request' });
    const draft = github.pulls[0] ?? expect.fail();
    draft.base = 'release';
    expect(await delivery().inspect(inspection)).toMatchObject({ reason: 'pull_request_missing', offerPatch: false });
    expect(github.requests.slice(before).join()).not.toContain('check-runs');
    expect(github.requests.join()).not.toContain('/reviews');
  });

  it('rejects a legacy repair without a number and a copied marker on a different draft', async () => {
    const { github, delivery, next } = await opened();
    const { update } = next({ 'fix.txt': 'ok\n' });
    const { pullRequest: _, ...legacy } = update;
    expect(await delivery().update(legacy)).toMatchObject({ reason: 'invalid_request' });
    const draft = github.pulls[0] ?? expect.fail();
    draft.number++;
    expect(await delivery().update(update)).toMatchObject({ reason: 'pull_request_missing', offerPatch: true });
    expect(github.requests.some((label) => label.startsWith('PATCH '))).toBe(false);
  });

  it('abandons the CI repair when the run stops during the final draft checks', async () => {
    const { github, delivery, next, head } = await opened();
    const { update } = next({ 'fix.txt': 'ok\n' });
    const mayPublish = vi.fn(() => false).mockReturnValueOnce(true);
    expect(await delivery().update(update, mayPublish)).toMatchObject({
      ok: false,
      reason: 'stopped',
      offerPatch: true,
    });
    expect(mayPublish).toHaveBeenCalledTimes(2);
    expect(github.requests.some((label) => label.startsWith('PATCH '))).toBe(false);
    expect(github.git(['-C', github.remote, 'rev-parse', BRANCH])).toBe(head);
  });

  it.each(['base', 'marker', 'branch', 'head', 'history'])(
    'leaves the saved patch when the %s changes during a CI repair',
    async (change) => {
      const { github, delivery, next, head } = await opened();
      const { update } = next({ 'fix.txt': 'ok\n' });
      const result = await delivery().update(update, () => {
        const draft = github.pulls[0] ?? expect.fail();
        if (change === 'base') draft.base = 'release';
        if (change === 'marker') draft.body = 'Another patch';
        if (change === 'branch') draft.head = 'main';
        if (change === 'history') github.rewriteBase();
        if (change === 'head') {
          github.fault = (label) =>
            label === 'GET /pulls/100'
              ? () =>
                  Response.json({
                    ...draft,
                    head: { ref: BRANCH, repo: { id: REPOSITORY_ID }, sha: 'f'.repeat(40) },
                    base: { ref: draft.base },
                  })
              : undefined;
        }
        return true;
      });
      expect(result).toMatchObject({
        ok: false,
        reason: change === 'history' ? 'base_moved' : 'pull_request_missing',
        offerPatch: true,
      });
      expect(github.requests.some((label) => label.startsWith('PATCH '))).toBe(false);
      expect(github.git(['-C', github.remote, 'rev-parse', BRANCH])).toBe(head);
    },
  );

  it('binds the latest verification to the fix commit and preserves the original pull request marker', async () => {
    const { github, delivery, next } = await opened();
    const { update } = next({ 'new.txt': 'ok\n' });
    const line = 'Verification: TEST_FAILED. Base ' + update.target.baseSha + ', patch ' + update.patchSha256 + '.';
    const revision = { ...update, evidence: [line, 'untrusted note'] };
    const result = await delivery().update(revision);
    expect(result).toMatchObject({ ok: true, changed: true });
    const message = github.show('-s', '--format=%B', BRANCH);
    expect(message).toContain(line);
    expect(message).not.toContain('untrusted note');
    expect(await delivery().update(revision)).toEqual(result);
  });

  it('adds one commit with exactly the new change on the head of the draft, also when repeated', async () => {
    const { github, delivery, next, head } = await opened();
    const { wanted, update } = next({ 'test/total.test.ts': 'ok\n' });
    const result = await delivery().update(update);
    expect(result).toMatchObject({ ok: true, changed: true });
    expect(github.tree(BRANCH)).toBe(wanted.tree);
    expect(github.show('-s', '--format=%P', BRANCH)).toBe(head);
    expect(await delivery().update(update)).toEqual(result);
    expect(github.requests.filter((label) => label.startsWith('PATCH '))).toHaveLength(1);
    expect(github.pulls).toHaveLength(1);
    expect(github.pulls[0]?.draft).toBe(true);
  });

  it.each(['dropped', 'lost'] as const)('finds out what became of a %s answer to the push', async (fault) => {
    const { github, delivery, next } = await opened();
    const { wanted, update } = next({ 'a.txt': 'a\n' });
    github.fault = (label) => (label.startsWith('PATCH ') ? fault : undefined);
    const first = await delivery().update(update);
    expect(first).toMatchObject(fault === 'lost' ? { ok: true } : { ok: false, reason: 'outcome_unknown' });
    github.fault = () => undefined;
    expect(await delivery().update(update)).toMatchObject({ ok: true, changed: true });
    expect(github.tree(BRANCH)).toBe(wanted.tree);
  });

  it('reports a patch that changes nothing on top of the head', async () => {
    const { delivery, next, head } = await opened();
    expect(await delivery().update(next({}).update)).toEqual({ ok: true, headSha: head, changed: false });
  });

  it('leaves a branch alone that holds a commit of someone else', async () => {
    const { github, delivery, next } = await opened();
    const { update } = next({ 'a.txt': 'a\n' });
    const theirs = github.git(['-C', github.remote, 'commit-tree', github.tree(BRANCH), '-p', BRANCH, '-m', 'Theirs']);
    github.git(['-C', github.remote, 'update-ref', `refs/heads/${BRANCH}`, theirs]);
    expect(await delivery().update(update)).toMatchObject({ ok: false, reason: 'delivery_conflict' });
    // Also when the caller takes their commit for the head.
    const over = { ...update, previousHead: theirs };
    expect(await delivery().update(over)).toMatchObject({ ok: false, reason: 'delivery_conflict' });
    expect(github.git(['-C', github.remote, 'rev-parse', BRANCH])).toBe(theirs);
  });

  it.each([{ draft: false }, { state: 'closed' }])('pushes nothing to a pull request that is %o', async (change) => {
    const { github, delivery, next, head } = await opened();
    Object.assign(github.pulls[0] as object, change);
    expect(await delivery().update(next({ 'a.txt': 'a\n' }).update)).toMatchObject({
      ok: false,
      reason: 'pull_request_closed',
    });
    expect(github.git(['-C', github.remote, 'rev-parse', BRANCH])).toBe(head);
  });

  it('refuses a change to CI files and stops when the caller no longer wants it', async () => {
    const { github, delivery, next, head } = await opened();
    const automation = next({ '.github/workflows/ci.yml': 'on: push\n' }).update;
    expect(await delivery().update(automation)).toMatchObject({ ok: false, reason: 'change_refused' });
    const { update } = next({ 'a.txt': 'a\n' });
    expect(await delivery().update(update, () => false)).toMatchObject({ ok: false, reason: 'stopped' });
    expect(github.git(['-C', github.remote, 'rev-parse', BRANCH])).toBe(head);
  });

  it('tells what CI reported about a failed check, but no secret', async () => {
    const { github, delivery } = await opened();
    const failure = { id: 5, name: 'test', status: 'completed', conclusion: 'failure' };
    github.checkRuns = [{ ...failure, output: { title: '1 test failed', annotations_count: 1 } }];
    github.annotations = [{ path: 'src/total.ts', start_line: 1, message: 'expected 3' }];
    const inspect = () =>
      delivery().inspect({ installationId: INSTALLATION, repositoryId: REPOSITORY_ID, pullRequest: 100 });
    expect(await inspect()).toMatchObject({
      checks: [{ name: 'test', outcome: 'failed', detail: '1 test failed\nsrc/total.ts:1 expected 3' }],
    });
    github.annotations = [{ path: 'a', start_line: 1, message: `token ghp_${'a1B2'.repeat(9)}` }];
    expect((await inspect()) as object).toMatchObject({ checks: [{ name: 'test', outcome: 'failed' }] });
    expect(JSON.stringify(await inspect())).not.toContain('ghp_');
  });
});
