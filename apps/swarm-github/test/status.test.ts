import { describe, expect, it } from 'vitest';
import { GitHub } from '../src/github.js';
import type { CommentRequest } from '../src/protocol.js';
import { GitHubStatus } from '../src/status.js';
import { APP_ID, INSTALLATION, REPOSITORY_ID } from './support/fake-github.js';
import { PKCS1, start } from './support/fixture.js';

const wanted: CommentRequest = {
  installationId: INSTALLATION,
  repositoryId: REPOSITORY_ID,
  issue: 12,
  key: 'swt_abc-12-1',
  state: 'started',
  reason: null,
  pullRequest: null,
  consoleUrl: 'https://gateway.example/console/swarm/swr_0123456789abcdef',
  commentId: null,
  since: 0,
  create: true,
};

function open() {
  const { github } = start();
  github.permissions.issues = 'write';
  // Like a new isolate: nothing is remembered from an earlier call.
  const status = () => new GitHubStatus(new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send));
  return { github, status };
}

describe('the status comment', () => {
  it('is one comment, edited in place, also when an answer is lost', async () => {
    const { github, status } = open();
    github.fault = (label) => (label === 'POST /issues/12/comments' ? 'lost' : undefined);
    expect(await status().comment(wanted)).toMatchObject({ ok: false, reason: 'unavailable' });
    github.fault = () => undefined;
    // The retry knows no id and finds what the lost call wrote.
    const again = await status().comment(wanted);
    expect(again).toEqual({ ok: true, commentId: 9000 });
    expect(github.comments).toHaveLength(1);
    const writes = () => github.requests.filter((label) => /^(POST|PATCH) \/issues/.test(label)).length;
    const before = writes();
    expect(await status().comment({ ...wanted, commentId: 9000 })).toEqual(again);
    expect(writes()).toBe(before);
    const done = { ...wanted, state: 'finished', pullRequest: 100, commentId: 9000 } as const;
    expect(await status().comment(done)).toEqual(again);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).toBe(
      [
        'AgentKit finished work on this issue.',
        'Draft pull request: https://github.com/acme/shop/pull/100',
        `[Open in AgentKit](${wanted.consoleUrl}) (for the owner)`,
        '<!-- agentkit-status key=swt_abc-12-1 -->',
      ].join('\n\n'),
    );
    expect(github.issuedTokens.at(-1)?.permissions).toEqual({ issues: 'write' });
  });

  it('leaves a comment of a person alone, also one that carries the marker', async () => {
    const { github, status } = open();
    github.comments.push({ id: 5, issue: 12, body: '<!-- agentkit-status key=swt_abc-12-1 -->', app: null });
    expect(await status().comment({ ...wanted, commentId: 5 })).toEqual({ ok: true, commentId: 9001 });
    expect(github.comments[0]?.body).toBe('<!-- agentkit-status key=swt_abc-12-1 -->');
  });

  it('writes nothing new when asked only to edit, and nothing without Issues write', async () => {
    const { github, status } = open();
    expect(await status().comment({ ...wanted, create: false })).toEqual({ ok: true, commentId: null });
    github.permissions.issues = 'read';
    expect(await status().permitted(wanted)).toMatchObject({ ok: false, reason: 'invalid_request' });
    expect(await status().permitted({ installationId: INSTALLATION, repositoryId: REPOSITORY_ID })).toEqual({
      ok: true,
      permitted: false,
    });
    expect(await status().comment(wanted)).toMatchObject({ ok: false, reason: 'permission_missing' });
    expect(github.comments).toEqual([]);
  });

  it('takes no words and no address of a caller', async () => {
    const { github, status } = open();
    for (const bad of [
      { ...wanted, body: 'hello' },
      { ...wanted, reason: 'because @everyone' },
      { ...wanted, consoleUrl: 'https://evil.example/login' },
      { ...wanted, consoleUrl: 'https://gateway.example/console/swarm/x?y=1' },
      { ...wanted, key: 'a --> b' },
    ]) {
      expect(await status().comment(bad as CommentRequest)).toMatchObject({ ok: false, reason: 'invalid_request' });
    }
    expect(github.requests).toEqual([]);
  });
});
