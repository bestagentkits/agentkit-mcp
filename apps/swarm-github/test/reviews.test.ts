import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deliverable, identity, start } from './support/fixture.js';

async function opened() {
  const { github, delivery, request } = start();
  const first = deliverable(request({ 'sum.txt': '1+1' }));
  const sent = await delivery().deliver(first);
  if (!sent.ok) throw new Error(sent.error.message);
  const { installationId, ...marker } = identity(first);
  const { number, headSha } = sent.pullRequest;
  const user = { id: 502, type: 'User' };
  github.people.set(user.id, 'bob');
  github.roles.set(user.id, 'write');
  const review = { id: 21, user, body: 'Also check the total.', commit_id: headSha, state: 'CHANGES_REQUESTED' };
  const inline = {
    pull_request_review_id: 21,
    user,
    commit_id: headSha,
    body: 'Use the second number.',
    path: 'src/total.ts',
    line: 7,
    diff_hunk: 'never include this',
  };
  const state = { reviews: [review] as unknown[], comments: [inline] as unknown[], partial: '' };
  github.fault = (label) => {
    const which =
      label === 'GET /pulls/100/reviews'
        ? 'reviews'
        : label === 'GET /pulls/100/reviews/21/comments'
          ? 'comments'
          : null;
    if (which)
      return () =>
        Response.json(
          state[which],
          state.partial === which ? { headers: { link: '<https://example.invalid>; rel="next"' } } : {},
        );
  };
  const base = { installationId, repositoryId: marker.target.repositoryId, pullRequest: number, userId: first.userId };
  const reviews = { ...marker, headSha };
  const inspect = () => delivery().inspect({ ...base, reviews });
  const text = 'Also check the total.\nsrc/total.ts:7 Use the second number.';
  const sha256 = createHash('sha256').update(text).digest('hex');
  const change = () => ({
    ...deliverable(request({ 'sum.txt': '1+1=2' })),
    previousHead: headSha,
    openedPatchSha256: first.patchSha256,
    previousPatchSha256: first.patchSha256,
    review: { id: review.id, sha256, pullRequest: number },
  });
  return { github, delivery, base, review, inline, state, reviews, inspect, change, text, sha256 };
}

describe('requested changes to a draft', () => {
  it('keeps review reads opt-in and requires the publisher, matching target and marked open draft', async () => {
    const h = await opened();
    expect(await h.delivery().inspect(h.base)).not.toHaveProperty('review');
    const { userId: _, ...base } = h.base;
    expect(await h.delivery().inspect({ ...base, reviews: h.reviews })).toMatchObject({
      ok: false,
      reason: 'invalid_request',
    });
    for (const override of [
      { target: { ...h.reviews.target, repositoryId: h.base.repositoryId + 1 } },
      { assignmentId: 'another' },
      { headSha: '1'.repeat(40) },
      { patchSha256: '2'.repeat(64) },
    ])
      expect(await h.delivery().inspect({ ...h.base, reviews: { ...h.reviews, ...override } })).toMatchObject({
        ok: false,
      });
    const draft = h.github.pulls[0];
    if (!draft) throw new Error('No draft');
    draft.draft = false;
    expect(await h.inspect()).toMatchObject({ ok: false, reason: 'pull_request_missing' });
    draft.draft = true;
    h.github.roles.delete(h.base.userId);
    expect(await h.inspect()).toMatchObject({ ok: false, reason: 'person_not_allowed' });
    expect(h.github.requests.some((label) => label.endsWith('/reviews'))).toBe(false);
  });

  it('takes only the current review by a person who can push and inline feedback belonging to that review', async () => {
    const h = await opened();
    h.github.people.set(503, 'claire');
    h.github.roles.set(503, 'read');
    h.state.reviews.unshift({ ...h.review, id: 19, body: 'earlier' });
    h.state.reviews.push(
      { ...h.review, id: 22, user: { id: 503, type: 'User' } },
      { ...h.review, id: 23, user: { id: 504, type: 'Bot' } },
      { ...h.review, id: 24, state: 'COMMENTED' },
    );
    for (const override of [
      { pull_request_review_id: 15 },
      { commit_id: '0'.repeat(40) },
      { user: { id: 503, type: 'User' } },
      { in_reply_to_id: 123 },
    ])
      h.state.comments.push({ ...h.inline, ...override, body: 'ignore' });
    const result = await h.inspect();
    expect(result.ok && result.review).toEqual({
      id: 21,
      text: h.text,
      sha256: h.sha256,
    });
    h.github.roles.set(502, 'read');
    expect(await h.inspect()).not.toHaveProperty('review');
  });

  it('ignores outdated, dismissed, replaced, partial, unparseable or secret feedback', async () => {
    const h = await opened();
    for (const state of ['APPROVED', 'DISMISSED']) {
      h.state.reviews = [h.review, { ...h.review, state, id: 22 }];
      expect(await h.inspect()).not.toHaveProperty('review');
    }
    for (const reviews of [[{ ...h.review, commit_id: '0'.repeat(40) }], Array(100).fill(h.review), [h.review, {}]]) {
      h.state.reviews = reviews;
      expect(await h.inspect()).not.toHaveProperty('review');
    }
    h.state.reviews = [h.review];
    for (const which of ['reviews', 'comments']) {
      h.state.partial = which;
      expect(await h.inspect()).not.toHaveProperty('review');
    }
    h.state.partial = '';
    h.review.body = `${'a'.repeat(3999)}🙂`;
    expect(await h.inspect()).toMatchObject({ review: { text: 'a'.repeat(3999) } });
    h.review.body = 'x'.repeat(5_000);
    expect(await h.inspect()).toMatchObject({ review: { text: 'x'.repeat(4_000) } });
    h.inline.body = `ghp_${'x'.repeat(36)}`;
    expect(await h.inspect()).not.toHaveProperty('review');
    expect(JSON.stringify(await h.inspect())).not.toContain('ghp_');
  });

  it('advances only the same draft and reconciles the push once', async () => {
    const h = await opened();
    const change = h.change();
    expect(await h.delivery().update({ ...change, review: { ...change.review, pullRequest: 101 } })).toMatchObject({
      ok: false,
    });
    expect(await h.delivery().update({ ...change, review: { ...change.review, id: 22 } })).toMatchObject({ ok: false });
    expect(h.github.requests.filter((label) => label.startsWith('PATCH '))).toEqual([]);
    const result = await h.delivery().update(change);
    expect(result).toMatchObject({ ok: true, changed: true });
    expect(await h.delivery().update(change)).toEqual(result);
    expect(h.github.pulls).toHaveLength(1);
    expect(h.github.requests.filter((label) => label.startsWith('PATCH '))).toHaveLength(1);
  });

  it.each(['review', 'inline'] as const)(
    'refuses a change when the %s text was edited under the same id',
    async (part) => {
      const h = await opened();
      const seen = await h.inspect();
      if (!seen.ok || !seen.review) throw new Error('Missing feedback');
      const update = h.change();
      expect(update.review.sha256).toBe(seen.review.sha256);
      const result = await h.delivery().update(update, () => {
        h[part].body = 'I withdraw this request.';
        return true;
      });
      expect(result).toMatchObject({ ok: false, reason: 'delivery_conflict' });
      expect(h.github.requests.some((label) => label.startsWith('PATCH '))).toBe(false);
    },
  );

  it('keeps the draft untouched if the reviewer loses push access while the fix is being prepared', async () => {
    const h = await opened();
    const result = await h.delivery().update(h.change(), () => {
      h.github.roles.delete(502);
      return true;
    });
    expect(result).toMatchObject({ ok: false, reason: 'delivery_conflict' });
    expect(h.github.requests.filter((label) => label.startsWith('PATCH '))).toEqual([]);
  });
});
