import { RunIdSchema } from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { canonicalJson } from '../policy/canonical-json.js';
import type { SqlDatabase } from '../store/sql.js';
import { LIVE_STANDARD_RUN } from './store.js';

const item = z.strictObject({
  runId: RunIdSchema,
  action: z.literal('draft.create'),
  destination: z.literal('owner.inbox'),
  resource: z.string().regex(/^[a-z0-9_-]{1,64}$/),
  body: z.string().min(1).max(8000),
});
const grant = z.strictObject({
  owner: z.string().min(1),
  clientId: z.string().min(1),
  grantId: z.string().min(1),
  requestId: z.uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  policy: z.literal('draft-1'),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
});
const live = `EXISTS (SELECT 1 FROM swarm_runs WHERE ${LIVE_STANDARD_RUN} AND id=?2 AND client_id=?4 AND grant_id=?5
  AND json_extract(request,'$.profile')='research')`;
const ttl = 300_000;

export async function previewInternalDraft(input: unknown) {
  const proposal = item.parse(input);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(proposal)));
  const digest = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
  return { proposal, digest, policy: 'draft-1' as const };
}

/**
 * Staging-only capability pilot. No public route, no generic MCP writes and no production verifier.
 * The trusted verifier supplies a human decision after showing the exact preview, never claims
 * decoded by the caller. The only effect is an encrypted draft in this gateway's private inbox.
 */
export async function stagingDraftInbox(options: {
  environment: 'staging';
  db: SqlDatabase;
  now: () => number;
  verifyOwnerDecision: (proof: unknown) => Promise<unknown>;
  seal: (content: string, binding: { owner: string; requestId: string }) => Promise<string>;
}) {
  if (options.environment !== 'staging') throw new Error('Draft pilot unavailable');
  const { db, now } = options;
  await db
    .prepare(`CREATE TABLE IF NOT EXISTS swarm_trial_draft(
    request_id TEXT PRIMARY KEY, owner TEXT NOT NULL, run_id TEXT NOT NULL, digest TEXT NOT NULL,
    draft_id TEXT UNIQUE, sealed TEXT, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('approved','draft','revoked')))`)
    .run();
  const denied = { ok: false } as const;
  const verified = async (proof: unknown) => {
    const decision = grant.safeParse(await options.verifyOwnerDecision(proof).catch(() => null)).data;
    if (
      !decision ||
      decision.issuedAt > now() ||
      decision.expiresAt <= now() ||
      decision.expiresAt - decision.issuedAt > ttl
    )
      return;
    return decision;
  };
  return {
    async approve(proof: unknown, input: unknown) {
      const view = await previewInternalDraft(input).catch(() => null);
      const g = await verified(proof);
      if (!view || !g || g.digest !== view.digest) return denied;
      const row = await db
        .prepare(`INSERT INTO swarm_trial_draft(request_id,owner,run_id,digest,issued_at,expires_at,state)
      SELECT ?6,?1,?2,?7,?8,?9,'approved' WHERE ${live} AND ?9>?3
      ON CONFLICT(request_id) DO NOTHING RETURNING request_id`)
        .bind(
          g.owner,
          view.proposal.runId,
          now(),
          g.clientId,
          g.grantId,
          g.requestId,
          g.digest,
          g.issuedAt,
          g.expiresAt,
        )
        .first();
      return row ? { ok: true as const } : denied;
    },
    async create(proof: unknown, input: unknown) {
      const view = await previewInternalDraft(input).catch(() => null);
      if (!view) return denied;
      const decision = await verified(proof);
      if (!decision || decision.digest !== view.digest) return denied;
      const sealed = await options.seal(canonicalJson(view.proposal), {
        owner: decision.owner,
        requestId: decision.requestId,
      });
      // The run can stop, the owner can revoke, or another request can win during encryption.
      const g = await verified(proof);
      if (!g || canonicalJson(g) !== canonicalJson(decision)) return denied;
      const row = await db
        .prepare(`UPDATE swarm_trial_draft
      SET draft_id=COALESCE(draft_id,?8), sealed=COALESCE(sealed,?9),state='draft'
      WHERE request_id=?6 AND owner=?1 AND run_id=?2 AND digest=?7 AND state IN ('approved','draft')
        AND issued_at<=?3 AND expires_at>?3 AND ${live} RETURNING draft_id`)
        .bind(
          g.owner,
          view.proposal.runId,
          now(),
          g.clientId,
          g.grantId,
          g.requestId,
          g.digest,
          crypto.randomUUID(),
          sealed,
        )
        .first<{ draft_id: string }>();
      return row ? { ok: true as const, draftId: row.draft_id } : denied;
    },
    /** Called only by the authenticated owner surface, including after a grant expires. */
    async discard(owner: string, requestId: string) {
      return (
        (
          await db
            .prepare(
              "UPDATE swarm_trial_draft SET sealed=NULL,state='revoked' WHERE owner=? AND request_id=? AND state<>'revoked'",
            )
            .bind(owner, requestId)
            .run()
        ).meta.changes === 1
      );
    },
    async purge() {
      return (await db.prepare('DELETE FROM swarm_trial_draft WHERE expires_at<=?').bind(now()).run()).meta.changes;
    },
  };
}
