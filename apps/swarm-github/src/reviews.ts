import { holdsSecret } from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { hexDigest } from './bytes.js';
import { DELIVERY_LIMITS } from './protocol.js';

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const author = z.object({ id, type: z.string() }).nullable();
const review = z.object({
  id,
  state: z.enum(['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']),
  commit_id: z.string().nullable(),
  user: author,
  body: z.string().nullable(),
});
const comment = z.object({
  pull_request_review_id: id.nullable(),
  commit_id: z.string(),
  user: author,
  body: z.string(),
  path: z.string(),
  line: id.nullish(),
  in_reply_to_id: id.nullish(),
});

// A full page is ambiguous even if an intermediary lost GitHub's Link header.
const PAGE = 100;
const reviews = z.array(review).max(PAGE - 1);
const comments = z.array(comment).max(PAGE - 1);

/** GitHub lists reviews oldest first. An approval or dismissal replaces a person's earlier request. */
export async function latestReview(
  number: number,
  head: string,
  read: (path: string) => Promise<unknown>,
  mayPush: (userId: number) => Promise<boolean>,
): Promise<{ id: number; sha256: string; text: string } | undefined> {
  const path = `/pulls/${number}/reviews`;
  const all = reviews.safeParse(await read(`${path}?per_page=${PAGE}`));
  if (!all.success) return;
  const seen = new Set<number>();
  for (const row of all.data.reverse()) {
    const user = row.user;
    if (user?.type !== 'User' || seen.has(user.id) || row.state === 'COMMENTED' || row.state === 'PENDING') continue;
    seen.add(user.id);
    if (row.state !== 'CHANGES_REQUESTED' || row.commit_id !== head) continue;
    if (!(await mayPush(user.id))) continue;
    const notes = comments.safeParse(await read(`${path}/${row.id}/comments?per_page=${PAGE}`));
    if (!notes.success) return;
    const lines = [row.body];
    for (const note of notes.data) {
      if (
        note.pull_request_review_id !== row.id ||
        note.commit_id !== head ||
        note.user?.id !== user.id ||
        note.user.type !== 'User' ||
        note.in_reply_to_id
      )
        continue;
      lines.push(`${note.path}${note.line ? `:${note.line}` : ''} ${note.body}`);
    }
    // Treat the whole review as untrusted data. Never pass a hunk. Check secrets before cutting.
    const text = lines.filter(Boolean).join('\n').trim();
    if (!text || holdsSecret(text)) return;
    // Edits keep the review id. Include even the text beyond the cut, where a withdrawal could be added.
    const sha256 = await hexDigest('SHA-256', new TextEncoder().encode(text));
    const shown = text.slice(0, DELIVERY_LIMITS.reviewChars).replace(/[\uD800-\uDBFF]$/, '');
    return { id: row.id, sha256, text: shown };
  }
}
