import { type AuditSink, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import {
  ENDED_SHARE_RETENTION_DAYS,
  EXPORT_PARTIAL_REASONS,
  EXPORT_SOURCES,
  type ExportPartialReason,
  type ExportSource,
  MAX_ACTIVE_SHARES_PER_OWNER,
  type ShareView,
} from '../../observability/sharing-views.js';
import { batchChanges, type SqlDatabase, type SqlValue } from '../../store/sql.js';

/**
 * Storage of read-only diagnostics shares (migration `0025_diagnostic_shares`). A share belongs to
 * the person who created it and grants its named recipients read access to one frozen, sanitized
 * snapshot (an artifact of the owner) until it expires or is revoked, never to the owner's live
 * records. Every statement binds the owner, or the recipient together with the share id, so no input
 * reaches another person's share. Creation, revocation and every recipient read commit with their
 * audit record or not at all.
 */

const DAY_MS = 86_400_000;
/** Ended shares one creation prunes at most. */
const PRUNE_LIMIT = 25;
/** Share ids bound per statement when loading recipients, under D1's 100-parameter limit. */
const RECIPIENT_CHUNK = 49;

export const SHARE_CREATE_ACTION = 'gateway.observability.share.create';
export const SHARE_REVOKE_ACTION = 'gateway.observability.share.revoke';
export const SHARE_ACCESS_ACTION = 'gateway.observability.share.access';

export interface ShareRow {
  id: string;
  owner: string;
  artifact_id: string;
  source: string;
  window_since: number;
  window_until: number;
  filters: string;
  record_count: number;
  partial_reasons: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}

export interface RecipientRow {
  share_id: string;
  recipient: string;
  access_count: number;
  last_accessed_at: number | null;
}

/** An unguessable share id: 256 random bits, base64url (43 characters). */
export function newShareId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const iso = (ms: number) => new Date(ms).toISOString();
/** Rounded down to the minute: the owner sees that a recipient read the share, not to the millisecond. */
const minute = (ms: number) => iso(ms - (ms % 60_000));

function parseFilters(raw: string): Record<string, string | number | boolean> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string | number | boolean] =>
          typeof entry[1] === 'string' || typeof entry[1] === 'number' || typeof entry[1] === 'boolean',
      ),
    );
  } catch {
    return {};
  }
}

function parseReasons(raw: string): ExportPartialReason[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? EXPORT_PARTIAL_REASONS.filter((reason) => (parsed as unknown[]).includes(reason))
      : [];
  } catch {
    return [];
  }
}

export function shareStatus(row: ShareRow, now: number): ShareView['status'] {
  if (row.revoked_at !== null) return 'revoked';
  return row.expires_at <= now ? 'expired' : 'active';
}

/** A share as its owner (with recipients and their reads) or a recipient (without) sees it. */
export function shareView(row: ShareRow, recipients: readonly RecipientRow[] | null, now: number): ShareView {
  const reasons = parseReasons(row.partial_reasons);
  return {
    id: row.id,
    role: recipients === null ? 'recipient' : 'owner',
    sharedBy: row.owner,
    source: (EXPORT_SOURCES as readonly string[]).includes(row.source) ? (row.source as ExportSource) : 'audit',
    window: { since: iso(row.window_since), until: iso(row.window_until) },
    filters: parseFilters(row.filters),
    recordCount: row.record_count,
    partial: reasons.length > 0,
    partialReasons: reasons,
    status: shareStatus(row, now),
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    revokedAt: row.revoked_at === null ? null : iso(row.revoked_at),
    recipients:
      recipients === null
        ? null
        : recipients.map((recipient) => ({
            subject: recipient.recipient,
            accessCount: recipient.access_count,
            lastAccessedAt: recipient.last_accessed_at === null ? null : minute(recipient.last_accessed_at),
          })),
  };
}

/**
 * The named recipients that are not people of this gateway: a subject with no audit record within
 * retention and no stored connection has never used it. One statement over a JSON list.
 */
export async function unknownRecipients(db: SqlDatabase, recipients: readonly string[]): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT value AS subject FROM json_each(?)
        WHERE NOT EXISTS (SELECT 1 FROM audit_events WHERE subject = value)
          AND NOT EXISTS (SELECT 1 FROM upstream_connections WHERE owner = value)`,
    )
    .bind(JSON.stringify(recipients))
    .all<{ subject: string }>();
  return results.map((row) => row.subject);
}

const ACTIVE_COUNT = 'SELECT COUNT(*) FROM diagnostic_shares WHERE owner = ? AND revoked_at IS NULL AND expires_at > ?';

/** The owner's active shares (not revoked, not expired). */
export async function activeShareCount(db: SqlDatabase, owner: string, now: number): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM diagnostic_shares WHERE owner = ? AND revoked_at IS NULL AND expires_at > ?')
    .bind(owner, now)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export interface NewShare {
  id: string;
  artifactId: string;
  source: ExportSource;
  window: { since: number; until: number };
  filters: Record<string, string | number | boolean>;
  recordCount: number;
  partialReasons: readonly ExportPartialReason[];
  recipients: readonly string[];
  expiresAt: number;
}

/**
 * Store a share with its recipients, in one batch with its audit record: the owner's active-share cap
 * is checked in the insert itself, and ended shares older than {@link ENDED_SHARE_RETENTION_DAYS} are
 * pruned first (at most 25). False when the cap refused it; nothing is then recorded.
 */
export async function insertShare(
  db: SqlDatabase,
  audit: AuditSink,
  principal: Principal,
  share: NewShare,
  now: number,
): Promise<boolean> {
  const owner = principal.subject;
  const ended = `SELECT id FROM diagnostic_shares WHERE owner = ? AND (revoked_at < ? OR expires_at < ?)
                   LIMIT ${PRUNE_LIMIT}`;
  const cutoff = now - ENDED_SHARE_RETENTION_DAYS * DAY_MS;
  const statements = [
    db.prepare(`DELETE FROM diagnostic_share_recipients WHERE share_id IN (${ended})`).bind(owner, cutoff, cutoff),
    db.prepare(`DELETE FROM diagnostic_shares WHERE id IN (${ended})`).bind(owner, cutoff, cutoff),
    db
      .prepare(
        `INSERT INTO diagnostic_shares (id, owner, artifact_id, source, window_since, window_until, filters,
           record_count, partial_reasons, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (${ACTIVE_COUNT}) < ?`,
      )
      .bind(
        share.id,
        owner,
        share.artifactId,
        share.source,
        share.window.since,
        share.window.until,
        JSON.stringify(share.filters),
        share.recordCount,
        JSON.stringify(share.partialReasons),
        now,
        share.expiresAt,
        owner,
        now,
        MAX_ACTIVE_SHARES_PER_OWNER,
      ),
    ...share.recipients.map((recipient) =>
      db
        .prepare(
          `INSERT INTO diagnostic_share_recipients (share_id, recipient, owner, created_at)
           SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM diagnostic_shares WHERE id = ? AND owner = ?)`,
        )
        .bind(share.id, recipient, owner, now, share.id, owner),
    ),
  ];
  const results = await recordWithChange(db, audit, principal, {
    statements,
    event: {
      action: SHARE_CREATE_ACTION,
      outcome: 'success',
      target: share.id,
      detail: {
        source: share.source,
        records: share.recordCount,
        recipients: share.recipients.join(' '),
        artifactId: share.artifactId,
        expiresAt: iso(share.expiresAt),
      },
    },
    guard: { sql: 'EXISTS (SELECT 1 FROM diagnostic_shares WHERE id = ? AND owner = ?)', params: [share.id, owner] },
    applied: (batch) => batchChanges(batch[2]) > 0,
  });
  return batchChanges(results[2]) > 0;
}

/** The recipients of the given shares, by share id, in chunks under the parameter limit. */
async function recipientsOf(db: SqlDatabase, owner: string, ids: readonly string[]) {
  const byShare = new Map<string, RecipientRow[]>();
  for (let offset = 0; offset < ids.length; offset += RECIPIENT_CHUNK) {
    const chunk = ids.slice(offset, offset + RECIPIENT_CHUNK);
    const { results } = await db
      .prepare(
        `SELECT share_id, recipient, access_count, last_accessed_at FROM diagnostic_share_recipients
          WHERE owner = ? AND share_id IN (${chunk.map(() => '?').join(', ')}) ORDER BY recipient`,
      )
      .bind(owner, ...chunk)
      .all<RecipientRow>();
    for (const row of results) {
      const list = byShare.get(row.share_id) ?? [];
      list.push(row);
      byShare.set(row.share_id, list);
    }
  }
  return byShare;
}

export interface SharePosition {
  at: number;
  id: string;
}

/** One page of the owner's shares (ended ones included until pruned), newest first, with recipients. */
export async function listOwnedShares(
  db: SqlDatabase,
  owner: string,
  page: { limit: number; after: SharePosition | null },
  now: number,
): Promise<{ items: ShareView[]; last: SharePosition | null; more: boolean }> {
  const params: SqlValue[] = [owner];
  if (page.after) params.push(page.after.at, page.after.at, page.after.id);
  const { results } = await db
    .prepare(
      `SELECT * FROM diagnostic_shares WHERE owner = ?${page.after ? ' AND (created_at < ? OR (created_at = ? AND id < ?))' : ''}
        ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .bind(...params, page.limit + 1)
    .all<ShareRow>();
  const rows = results.slice(0, page.limit);
  const recipients = await recipientsOf(
    db,
    owner,
    rows.map((row) => row.id),
  );
  const last = rows.at(-1);
  return {
    items: rows.map((row) => shareView(row, recipients.get(row.id) ?? [], now)),
    last: last ? { at: last.created_at, id: last.id } : null,
    more: results.length > page.limit,
  };
}

/** One page of the active shares naming `recipient`, newest first, without other recipients. */
export async function listReceivedShares(
  db: SqlDatabase,
  recipient: string,
  page: { limit: number; after: SharePosition | null },
  now: number,
): Promise<{ items: ShareView[]; last: SharePosition | null; more: boolean }> {
  const params: SqlValue[] = [recipient, now];
  if (page.after) params.push(page.after.at, page.after.at, page.after.id);
  const { results } = await db
    .prepare(
      `SELECT s.* FROM diagnostic_share_recipients r JOIN diagnostic_shares s ON s.id = r.share_id AND s.owner = r.owner
        WHERE r.recipient = ? AND s.revoked_at IS NULL AND s.expires_at > ?${
          page.after ? ' AND (r.created_at < ? OR (r.created_at = ? AND r.share_id < ?))' : ''
        }
        ORDER BY r.created_at DESC, r.share_id DESC LIMIT ?`,
    )
    .bind(...params, page.limit + 1)
    .all<ShareRow>();
  const rows = results.slice(0, page.limit);
  const last = rows.at(-1);
  return {
    items: rows.map((row) => shareView(row, null, now)),
    last: last ? { at: last.created_at, id: last.id } : null,
    more: results.length > page.limit,
  };
}

/**
 * The share with this id as `subject` may see it: as its owner (any status, with recipients), or as
 * a named recipient. Null when the subject is neither, exactly like a share that does not exist.
 */
export async function findShareFor(
  db: SqlDatabase,
  subject: string,
  id: string,
  now: number,
): Promise<{ row: ShareRow; view: ShareView } | null> {
  const row = await db
    .prepare(
      `SELECT * FROM diagnostic_shares s WHERE s.id = ? AND (s.owner = ? OR EXISTS (
         SELECT 1 FROM diagnostic_share_recipients r WHERE r.share_id = s.id AND r.owner = s.owner AND r.recipient = ?))`,
    )
    .bind(id, subject, subject)
    .first<ShareRow>();
  if (!row) return null;
  if (row.owner !== subject) return { row, view: shareView(row, null, now) };
  const recipients = await recipientsOf(db, subject, [row.id]);
  return { row, view: shareView(row, recipients.get(row.id) ?? [], now) };
}

/**
 * The audit principal of a recipient's read, recorded in the owner's trail: the gateway acting for
 * the owner (like an artifact download), through the recipient's client, with the recipient named in
 * the detail. The owner can then see every read of what they shared in their own Audit Explorer.
 */
function accessPrincipal(owner: string, recipient: Principal): Principal {
  return { subject: owner, clientId: recipient.clientId, scopes: [], expiresAt: 0, kind: 'system' };
}

/**
 * Count a recipient's read of an active share, in one batch with its audit record. False when the
 * share ended or no longer names the recipient (nothing is recorded then).
 */
export async function recordShareAccess(
  db: SqlDatabase,
  audit: AuditSink,
  recipient: Principal,
  row: ShareRow,
  now: number,
): Promise<boolean> {
  const active = `EXISTS (SELECT 1 FROM diagnostic_shares WHERE id = ? AND owner = ? AND revoked_at IS NULL AND expires_at > ?)`;
  const results = await recordWithChange(db, audit, accessPrincipal(row.owner, recipient), {
    statements: [
      db
        .prepare(
          `UPDATE diagnostic_share_recipients SET access_count = access_count + 1, last_accessed_at = ?
            WHERE share_id = ? AND owner = ? AND recipient = ? AND ${active}`,
        )
        .bind(now, row.id, row.owner, recipient.subject, row.id, row.owner, now),
    ],
    event: {
      action: SHARE_ACCESS_ACTION,
      outcome: 'success',
      target: row.id,
      detail: { recipient: recipient.subject, source: row.source, records: row.record_count },
    },
    guard: {
      sql: `EXISTS (SELECT 1 FROM diagnostic_share_recipients WHERE share_id = ? AND owner = ? AND recipient = ? AND last_accessed_at = ?) AND ${active}`,
      params: [row.id, row.owner, recipient.subject, now, row.id, row.owner, now],
    },
    applied: (batch) => batchChanges(batch[0]) > 0,
  });
  return batchChanges(results[0]) > 0;
}

/**
 * Revoke the owner's active share, in one batch with its audit record. `ended` when it was already
 * revoked or had expired, `not_found` when the owner has no such share.
 */
export async function revokeShare(
  db: SqlDatabase,
  audit: AuditSink,
  principal: Principal,
  id: string,
  now: number,
): Promise<{ ok: true; row: ShareRow } | { ok: false; error: 'not_found' | 'ended' }> {
  const owner = principal.subject;
  const results = await recordWithChange(db, audit, principal, {
    statements: [
      db
        .prepare(
          'UPDATE diagnostic_shares SET revoked_at = ? WHERE id = ? AND owner = ? AND revoked_at IS NULL AND expires_at > ?',
        )
        .bind(now, id, owner, now),
    ],
    event: { action: SHARE_REVOKE_ACTION, outcome: 'success', target: id },
    guard: {
      sql: 'EXISTS (SELECT 1 FROM diagnostic_shares WHERE id = ? AND owner = ? AND revoked_at = ?)',
      params: [id, owner, now],
    },
    applied: (batch) => batchChanges(batch[0]) > 0,
  });
  if (batchChanges(results[0]) > 0) {
    const row = await db
      .prepare('SELECT * FROM diagnostic_shares WHERE id = ? AND owner = ?')
      .bind(id, owner)
      .first<ShareRow>();
    if (row) return { ok: true, row };
  }
  const existing = await db
    .prepare('SELECT 1 AS found FROM diagnostic_shares WHERE id = ? AND owner = ?')
    .bind(id, owner)
    .first();
  return { ok: false, error: existing ? 'ended' : 'not_found' };
}
