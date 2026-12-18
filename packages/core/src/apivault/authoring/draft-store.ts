import { batchChanges, type SqlDatabase, type SqlStatement } from '../../store/sql.js';
import type { DraftContent } from './draft.js';

/**
 * Stored drafts (ADR 0037, table `api_vault_drafts`): owner-scoped, immutable once written, kept
 * for {@link DRAFT_TTL_MS} and at most {@link MAX_DRAFTS_PER_OWNER} live ones per owner. Every
 * insert also deletes a bounded batch of expired drafts of any owner, so no scheduled step is
 * needed. A draft never holds a secret; its content is what the agent and the reviewer see.
 */

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFTS_PER_OWNER = 20;
/** Expired drafts one insert deletes at most. */
const EXPIRED_SWEEP = 50;

export interface StoredDraft {
  id: string;
  owner: string;
  /** The OAuth client that drafted it. */
  clientId: string;
  digest: string;
  content: DraftContent;
  createdAt: number;
  expiresAt: number;
}

interface DraftRow {
  id: string;
  owner: string;
  client_id: string;
  digest: string;
  content: string;
  created_at: number;
  expires_at: number;
}

function toDraft(row: DraftRow): StoredDraft | null {
  let content: DraftContent;
  try {
    content = JSON.parse(row.content) as DraftContent;
  } catch {
    return null;
  }
  return {
    id: row.id,
    owner: row.owner,
    clientId: row.client_id,
    digest: row.digest,
    content,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export function createDraftStore(db: SqlDatabase, now: () => number = Date.now) {
  return {
    /**
     * Store a draft unless the owner already holds the most live drafts (counted in the same
     * statement, so racing inserts cannot pass the cap). Returns the stored draft, or null at the cap.
     */
    async insert(owner: string, clientId: string, digest: string, content: DraftContent): Promise<StoredDraft | null> {
      const at = now();
      const id = crypto.randomUUID();
      const expiresAt = at + DRAFT_TTL_MS;
      const sweep = db
        .prepare(
          `DELETE FROM api_vault_drafts WHERE rowid IN
             (SELECT rowid FROM api_vault_drafts WHERE expires_at <= ? LIMIT ?)`,
        )
        .bind(at, EXPIRED_SWEEP);
      const insert = db
        .prepare(
          `INSERT INTO api_vault_drafts (id, owner, client_id, digest, content, created_at, expires_at)
           SELECT ?, ?, ?, ?, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM api_vault_drafts WHERE owner = ? AND expires_at > ?) < ?`,
        )
        .bind(id, owner, clientId, digest, JSON.stringify(content), at, expiresAt, owner, at, MAX_DRAFTS_PER_OWNER);
      const [, inserted] = await db.batch([sweep, insert]);
      if (batchChanges(inserted) === 0) return null;
      return { id, owner, clientId, digest, content, createdAt: at, expiresAt };
    },

    async get(owner: string, id: string): Promise<StoredDraft | null> {
      const row = await db
        .prepare('SELECT * FROM api_vault_drafts WHERE id = ? AND owner = ? AND expires_at > ?')
        .bind(id, owner, now())
        .first<DraftRow>();
      return row ? toDraft(row) : null;
    },

    /** The owner's live drafts, newest first (at most the per-owner cap exist). */
    async list(owner: string): Promise<StoredDraft[]> {
      const { results } = await db
        .prepare(
          'SELECT * FROM api_vault_drafts WHERE owner = ? AND expires_at > ? ORDER BY created_at DESC, id LIMIT ?',
        )
        .bind(owner, now(), MAX_DRAFTS_PER_OWNER)
        .all<DraftRow>();
      return results.map(toDraft).filter((draft): draft is StoredDraft => draft !== null);
    },

    /** Whether `clientId` drafted one of the owner's live drafts (at most the per-owner cap are read). */
    async heldBy(owner: string, clientId: string): Promise<boolean> {
      const row = await db
        .prepare('SELECT 1 AS held FROM api_vault_drafts WHERE owner = ? AND expires_at > ? AND client_id = ? LIMIT 1')
        .bind(owner, now(), clientId)
        .first<{ held: number }>();
      return row !== null;
    },

    /** The statement that deletes the owner's draft (live or expired). */
    remove(owner: string, id: string): SqlStatement {
      return db.prepare('DELETE FROM api_vault_drafts WHERE id = ? AND owner = ?').bind(id, owner);
    },
  };
}

export type DraftStore = ReturnType<typeof createDraftStore>;
