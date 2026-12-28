import { batchChanges, type SqlDatabase, type SqlStatement } from '../../store/sql.js';
import { type SourceConfig, SYNC_LIMITS, type SyncSourceFormat, type SyncSourceKind } from './source-model.js';

/**
 * Storage of sync sources and proposals (ADR 0045, migration `0055_api_vault_sync`). Every read and
 * write is scoped to the owner and the collection; limits are checked inside the insert statement,
 * so racing inserts cannot pass them. A source stores its fetch URL and validators, never a
 * document; a proposal stores secret-free definitions and counts, never a log or a payload.
 */

export const SOURCE_STATUSES = ['unchecked', 'unchanged', 'in_sync', 'changed', 'error'] as const;
export type SourceStatus = (typeof SOURCE_STATUSES)[number];
export const PROPOSAL_ORIGINS = ['source', 'log', 'history'] as const;
export type ProposalOrigin = (typeof PROPOSAL_ORIGINS)[number];
export const PROPOSAL_STATUSES = ['pending', 'applied', 'dismissed', 'superseded'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
/** The states a proposal is listed by: a pending proposal past its expiry is `expired`. */
export const PROPOSAL_STATES = [...PROPOSAL_STATUSES, 'expired'] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

/** How long a proposal can be applied. */
export const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Live pending proposals one collection may hold. */
export const MAX_PENDING_PROPOSALS = 20;
/** Expired proposals one insert deletes at most. */
const EXPIRED_SWEEP = 50;
/** After this many failures in a row, a source is checked at most once a week until it answers. */
const MAX_BACKOFF_FAILURES = 6;

export interface SyncSource {
  id: string;
  owner: string;
  connectionId: string;
  kind: SyncSourceKind;
  url: string;
  format: SyncSourceFormat;
  git: SourceConfig['git'];
  intervalMinutes: number;
  enabled: boolean;
  etag: string | null;
  lastModified: string | null;
  contentDigest: string | null;
  status: SourceStatus;
  errorCode: string | null;
  failures: number;
  checkedAt: number | null;
  changedAt: number | null;
  nextCheckAt: number;
  createdByClient: string;
  createdAt: number;
  updatedAt: number;
}

interface SourceRow {
  id: string;
  owner: string;
  connection_id: string;
  kind: string;
  config: string;
  url: string;
  format: string;
  interval_minutes: number;
  enabled: number;
  etag: string | null;
  last_modified: string | null;
  content_digest: string | null;
  status: string;
  error_code: string | null;
  failures: number;
  checked_at: number | null;
  changed_at: number | null;
  next_check_at: number;
  created_by_client: string;
  created_at: number;
  updated_at: number;
}

function toSource(row: SourceRow): SyncSource {
  let git: SourceConfig['git'] = null;
  try {
    git = (JSON.parse(row.config) as { git?: SourceConfig['git'] }).git ?? null;
  } catch {
    git = null;
  }
  return {
    id: row.id,
    owner: row.owner,
    connectionId: row.connection_id,
    kind: row.kind as SyncSourceKind,
    url: row.url,
    format: row.format as SyncSourceFormat,
    git,
    intervalMinutes: row.interval_minutes,
    enabled: row.enabled === 1,
    etag: row.etag,
    lastModified: row.last_modified,
    contentDigest: row.content_digest,
    status: row.status as SourceStatus,
    errorCode: row.error_code,
    failures: row.failures,
    checkedAt: row.checked_at,
    changedAt: row.changed_at,
    nextCheckAt: row.next_check_at,
    createdByClient: row.created_by_client,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface SyncProposal {
  id: string;
  owner: string;
  connectionId: string;
  origin: ProposalOrigin;
  sourceId: string | null;
  status: ProposalStatus;
  proposedBy: { subject: string; clientId: string };
  /** The client that added the source a source proposal came from; null for a log or history one. */
  sourceClient: string | null;
  /** The client whose request produced it (an on-demand check, an upload, a history read); null when scheduled. */
  requestedByClient: string | null;
  /** Computed from opted-in payload history: only a person reads it (ADR 0036). */
  personOnly: boolean;
  baseVersion: number;
  digest: string;
  content: ProposalContent;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  decidedByClient: string | null;
}

/** The secret-free part of a proposal: what it would apply and why. */
export interface ProposalContent {
  format: string;
  title: string | null;
  /** The operations the apply would store, as definitions (validated again when applied). */
  operations: Record<string, unknown>[];
  diff: Record<string, unknown>;
  conflicts: Record<string, unknown>[];
  omissions: Record<string, unknown>[];
  suggestions: Record<string, unknown>[];
  suggestionsTotal: number;
  evidence: Record<string, unknown>;
  impact: Record<string, unknown> | null;
}

interface ProposalRow {
  id: string;
  owner: string;
  connection_id: string;
  origin: string;
  source_id: string | null;
  status: string;
  proposed_by_subject: string;
  proposed_by_client: string;
  source_client: string | null;
  requested_by_client: string | null;
  person_only: number | null;
  base_version: number;
  digest: string;
  content: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_by_client: string | null;
}

function toProposal(row: ProposalRow): SyncProposal | null {
  let content: ProposalContent;
  try {
    content = JSON.parse(row.content) as ProposalContent;
  } catch {
    return null;
  }
  return {
    id: row.id,
    owner: row.owner,
    connectionId: row.connection_id,
    origin: row.origin as ProposalOrigin,
    sourceId: row.source_id,
    status: row.status as ProposalStatus,
    proposedBy: { subject: row.proposed_by_subject, clientId: row.proposed_by_client },
    sourceClient: row.source_client ?? null,
    requestedByClient: row.requested_by_client ?? null,
    personOnly: row.person_only === 1,
    baseVersion: row.base_version,
    digest: row.digest,
    content,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    decidedByClient: row.decided_by_client,
  };
}

/**
 * The clients that may not apply a proposal: the one it is attributed to, the one that added its
 * source (it chose the document) and the one whose request produced it (ADR 0045 §8).
 */
export function proposalClients(proposal: SyncProposal): string[] {
  return [
    ...new Set(
      [proposal.proposedBy.clientId, proposal.sourceClient, proposal.requestedByClient].filter(
        (client): client is string => client !== null,
      ),
    ),
  ];
}

/** Due sources one owner is given before every other owner's next one, in a scheduled run. */
const ROUND_ROBIN = 'ROW_NUMBER() OVER (PARTITION BY owner ORDER BY next_check_at, id)';

/** The status a proposal reads as now: a pending one past its expiry is `expired`. */
export function proposalState(proposal: SyncProposal, now: number): ProposalState {
  return proposal.status === 'pending' && proposal.expiresAt <= now ? 'expired' : proposal.status;
}

/** When a source is checked next after a check that ended with `failures` failures in a row. */
export function nextCheckAt(now: number, intervalMinutes: number, failures: number): number {
  const interval = intervalMinutes * 60_000;
  if (failures === 0) return now + interval;
  const backoff = interval * 2 ** Math.min(failures - 1, MAX_BACKOFF_FAILURES);
  return now + Math.min(backoff, SYNC_LIMITS.maxIntervalMinutes * 60_000);
}

export interface SourceOutcome {
  status: SourceStatus;
  errorCode: string | null;
  etag?: string | null;
  lastModified?: string | null;
  contentDigest?: string | null;
  changed: boolean;
}

export function createSyncStore(db: SqlDatabase, now: () => number = Date.now) {
  return {
    /** The statement that stores a source unless the collection or owner already holds the most. */
    insertSource(
      owner: string,
      connectionId: string,
      id: string,
      config: SourceConfig,
      clientId: string,
    ): SqlStatement {
      const at = now();
      return db
        .prepare(
          `INSERT INTO api_sync_sources (id, owner, connection_id, kind, config, url, format, interval_minutes, enabled,
             status, failures, next_check_at, created_by_client, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unchecked', 0, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')
             AND (SELECT COUNT(*) FROM api_sync_sources WHERE owner = ? AND connection_id = ?) < ?
             AND (SELECT COUNT(*) FROM api_sync_sources WHERE owner = ?) < ?`,
        )
        .bind(
          id,
          owner,
          connectionId,
          config.kind,
          JSON.stringify({ git: config.git }),
          config.url,
          config.format,
          config.intervalMinutes,
          config.enabled ? 1 : 0,
          // A new source is due at once: the scheduled run (or a check) reads it first.
          at,
          clientId,
          at,
          at,
          owner,
          connectionId,
          owner,
          connectionId,
          SYNC_LIMITS.maxSourcesPerConnection,
          owner,
          SYNC_LIMITS.maxSourcesPerOwner,
        );
    },

    async countSources(owner: string, connectionId: string): Promise<{ connection: number; owner: number }> {
      const row = await db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM api_sync_sources WHERE owner = ? AND connection_id = ?) AS connection,
                  (SELECT COUNT(*) FROM api_sync_sources WHERE owner = ?) AS total`,
        )
        .bind(owner, connectionId, owner)
        .first<{ connection: number; total: number }>();
      return { connection: row?.connection ?? 0, owner: row?.total ?? 0 };
    },

    async listSources(owner: string, connectionId: string): Promise<SyncSource[]> {
      const { results } = await db
        .prepare('SELECT * FROM api_sync_sources WHERE owner = ? AND connection_id = ? ORDER BY created_at, id LIMIT ?')
        .bind(owner, connectionId, SYNC_LIMITS.maxSourcesPerConnection)
        .all<SourceRow>();
      return results.map(toSource);
    },

    async getSource(owner: string, connectionId: string, id: string): Promise<SyncSource | null> {
      const row = await db
        .prepare('SELECT * FROM api_sync_sources WHERE id = ? AND owner = ? AND connection_id = ?')
        .bind(id, owner, connectionId)
        .first<SourceRow>();
      return row ? toSource(row) : null;
    },

    removeSource(owner: string, connectionId: string, id: string): SqlStatement {
      return db
        .prepare('DELETE FROM api_sync_sources WHERE id = ? AND owner = ? AND connection_id = ?')
        .bind(id, owner, connectionId);
    },

    /**
     * Enabled sources due by `at`, across owners: the scheduled run's selection. Owners take turns
     * (each owner's oldest due source first, then each one's second, ...), so one owner's many sources
     * never hold every slot of a run.
     */
    async dueSources(
      at: number,
      limit: number,
      idleSince: number,
    ): Promise<{ source: SyncSource; agentHosts: string | null }[]> {
      if (limit <= 0) return [];
      const { results } = await db
        .prepare(
          `SELECT *, (SELECT agent_hosts FROM service_tenants WHERE subject = owner) AS agent_hosts
           FROM (SELECT *, ${ROUND_ROBIN} AS turn FROM api_sync_sources
             WHERE enabled = 1 AND next_check_at <= ? AND NOT EXISTS (
               SELECT 1 FROM service_tenants t WHERE t.subject = api_sync_sources.owner AND t.last_seen_at <= ?))
           ORDER BY turn, next_check_at, id LIMIT ?`,
        )
        .bind(at, idleSince, limit)
        .all<SourceRow & { agent_hosts: string | null }>();
      return results.map((row) => ({ source: toSource(row), agentHosts: row.agent_hosts }));
    },

    /**
     * The statement that records a check's outcome and schedules the next one. With `proposalId` (a
     * changed document whose proposal is inserted in the same batch), the change is recorded only when
     * that proposal was stored; otherwise the check ends `limit_reached` and the document is read
     * again next time.
     */
    recordCheck(source: SyncSource, outcome: SourceOutcome, proposalId?: string): SqlStatement {
      const at = now();
      const failures = outcome.status === 'error' ? source.failures + 1 : 0;
      const keep = outcome.status === 'error';
      const etag = keep ? source.etag : (outcome.etag ?? null);
      const lastModified = keep ? source.lastModified : (outcome.lastModified ?? null);
      const digest = keep ? source.contentDigest : (outcome.contentDigest ?? source.contentDigest);
      const stored = 'EXISTS (SELECT 1 FROM api_sync_proposals WHERE id = ?)';
      if (proposalId === undefined) {
        return db
          .prepare(
            `UPDATE api_sync_sources SET status = ?, error_code = ?, failures = ?, checked_at = ?, next_check_at = ?,
               etag = ?, last_modified = ?, content_digest = ?, changed_at = CASE WHEN ? THEN ? ELSE changed_at END,
               updated_at = ?
             WHERE id = ? AND owner = ?`,
          )
          .bind(
            outcome.status,
            outcome.errorCode,
            failures,
            at,
            nextCheckAt(at, source.intervalMinutes, failures),
            etag,
            lastModified,
            digest,
            outcome.changed ? 1 : 0,
            at,
            at,
            source.id,
            source.owner,
          );
      }
      return db
        .prepare(
          `UPDATE api_sync_sources SET
             status = CASE WHEN ${stored} THEN ? ELSE 'error' END,
             error_code = CASE WHEN ${stored} THEN NULL ELSE 'limit_reached' END,
             failures = 0, checked_at = ?, next_check_at = ?,
             etag = CASE WHEN ${stored} THEN ? ELSE etag END,
             last_modified = CASE WHEN ${stored} THEN ? ELSE last_modified END,
             content_digest = CASE WHEN ${stored} THEN ? ELSE content_digest END,
             changed_at = CASE WHEN ${stored} THEN ? ELSE changed_at END,
             updated_at = ?
           WHERE id = ? AND owner = ?`,
        )
        .bind(
          proposalId,
          outcome.status,
          proposalId,
          at,
          nextCheckAt(at, source.intervalMinutes, 0),
          proposalId,
          etag,
          proposalId,
          lastModified,
          proposalId,
          digest,
          proposalId,
          at,
          at,
          source.id,
          source.owner,
        );
    },

    /**
     * The statements that store a proposal: expired ones of any owner are swept (bounded), the
     * pending ones of the same source superseded (a newer document replaces an older proposal), and
     * the new one inserted unless the collection already holds the most live pending proposals.
     */
    insertProposal(
      proposal: Omit<SyncProposal, 'createdAt' | 'expiresAt' | 'decidedAt' | 'decidedByClient' | 'status'>,
    ): {
      statements: SqlStatement[];
      expiresAt: number;
      createdAt: number;
    } {
      const at = now();
      const expiresAt = at + PROPOSAL_TTL_MS;
      const statements = [
        db
          .prepare(
            `DELETE FROM api_sync_proposals WHERE rowid IN
               (SELECT rowid FROM api_sync_proposals WHERE expires_at <= ? LIMIT ?)`,
          )
          .bind(at, EXPIRED_SWEEP),
      ];
      if (proposal.sourceId !== null) {
        statements.push(
          db
            .prepare(
              `UPDATE api_sync_proposals SET status = 'superseded', decided_at = ?
               WHERE owner = ? AND connection_id = ? AND source_id = ? AND status = 'pending'`,
            )
            .bind(at, proposal.owner, proposal.connectionId, proposal.sourceId),
        );
      }
      statements.push(
        db
          .prepare(
            `INSERT INTO api_sync_proposals (id, owner, connection_id, origin, source_id, status, proposed_by_subject,
               proposed_by_client, source_client, requested_by_client, person_only, base_version, digest, content,
               created_at, expires_at)
             SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')
               AND (SELECT COUNT(*) FROM api_sync_proposals
                    WHERE owner = ? AND connection_id = ? AND status = 'pending' AND expires_at > ?) < ?`,
          )
          .bind(
            proposal.id,
            proposal.owner,
            proposal.connectionId,
            proposal.origin,
            proposal.sourceId,
            proposal.proposedBy.subject,
            proposal.proposedBy.clientId,
            proposal.sourceClient,
            proposal.requestedByClient,
            proposal.personOnly ? 1 : 0,
            proposal.baseVersion,
            proposal.digest,
            JSON.stringify(proposal.content),
            at,
            expiresAt,
            proposal.owner,
            proposal.connectionId,
            proposal.owner,
            proposal.connectionId,
            at,
            MAX_PENDING_PROPOSALS,
          ),
      );
      return { statements, expiresAt, createdAt: at };
    },

    /** Whether the statement at `index` of a batch's results (a proposal insert) wrote its row. */
    insertedAt(results: readonly unknown[], index: number): boolean {
      return batchChanges(results[index]) > 0;
    },

    async listProposals(
      owner: string,
      connectionId: string,
      state: ProposalState | null,
      page: { limit: number; offset: number },
    ): Promise<{ items: SyncProposal[]; total: number }> {
      const at = now();
      let filter = '';
      const values: (string | number)[] = [owner, connectionId];
      if (state === 'pending') {
        filter = " AND status = 'pending' AND expires_at > ?";
        values.push(at);
      } else if (state === 'expired') {
        filter = " AND status = 'pending' AND expires_at <= ?";
        values.push(at);
      } else if (state !== null) {
        filter = ' AND status = ?';
        values.push(state);
      }
      const [list, count] = await Promise.all([
        db
          .prepare(
            `SELECT * FROM api_sync_proposals WHERE owner = ? AND connection_id = ?${filter}
             ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
          )
          .bind(...values, page.limit, page.offset)
          .all<ProposalRow>(),
        db
          .prepare(`SELECT COUNT(*) AS n FROM api_sync_proposals WHERE owner = ? AND connection_id = ?${filter}`)
          .bind(...values)
          .first<{ n: number }>(),
      ]);
      return {
        items: list.results.map(toProposal).filter((entry): entry is SyncProposal => entry !== null),
        total: count?.n ?? 0,
      };
    },

    async getProposal(owner: string, connectionId: string, id: string): Promise<SyncProposal | null> {
      const row = await db
        .prepare('SELECT * FROM api_sync_proposals WHERE id = ? AND owner = ? AND connection_id = ?')
        .bind(id, owner, connectionId)
        .first<ProposalRow>();
      return row ? toProposal(row) : null;
    },

    /** Pending, live proposals of a collection: how many, and the newest. */
    async pendingSummary(
      owner: string,
      connectionId: string,
    ): Promise<{ pending: number; latestId: string | null; latestAt: number | null }> {
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS n, MAX(created_at) AS latest_at,
             (SELECT id FROM api_sync_proposals WHERE owner = ? AND connection_id = ? AND status = 'pending'
                AND expires_at > ? ORDER BY created_at DESC, id LIMIT 1) AS latest_id
           FROM api_sync_proposals WHERE owner = ? AND connection_id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .bind(owner, connectionId, now(), owner, connectionId, now())
        .first<{ n: number; latest_at: number | null; latest_id: string | null }>();
      return { pending: row?.n ?? 0, latestId: row?.latest_id ?? null, latestAt: row?.latest_at ?? null };
    },

    /** Whether a proposal is still pending and live: what an apply's batch was decided on. */
    async isPending(owner: string, connectionId: string, id: string): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT 1 AS live FROM api_sync_proposals
           WHERE id = ? AND owner = ? AND connection_id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .bind(id, owner, connectionId, now())
        .first<{ live: number }>();
      return row !== null;
    },

    /**
     * A statement that fails its whole batch unless the proposal is still pending and live, so an
     * apply never writes the registry for a proposal that expired, was dismissed or was superseded
     * while it ran. As in the version check, `json()` of a text that is not JSON raises.
     */
    expectPending(owner: string, connectionId: string, id: string): SqlStatement {
      return db
        .prepare(
          `SELECT json(CASE WHEN EXISTS (SELECT 1 FROM api_sync_proposals WHERE id = ? AND owner = ? AND connection_id = ?
             AND status = 'pending' AND expires_at > ?) THEN '0' ELSE 'proposal_closed' END) AS fresh`,
        )
        .bind(id, owner, connectionId, now());
    },

    /** The statement that closes a pending, live proposal as applied or dismissed. */
    decide(
      owner: string,
      connectionId: string,
      id: string,
      status: 'applied' | 'dismissed',
      clientId: string,
    ): SqlStatement {
      const at = now();
      return db
        .prepare(
          `UPDATE api_sync_proposals SET status = ?, decided_at = ?, decided_by_client = ?
           WHERE id = ? AND owner = ? AND connection_id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .bind(status, at, clientId, id, owner, connectionId, at);
    },
  };
}

export type SyncStore = ReturnType<typeof createSyncStore>;
