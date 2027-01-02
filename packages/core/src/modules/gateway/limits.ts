import type { OwnerScope } from '../../store/owner-scope.js';
import type { SqlDatabase } from '../../store/sql.js';

/** Longest a call may take within the request that made it, or just after its response. */
export const REQUEST_CALL_TIMEOUT_MS = 30_000;
/**
 * Longest a call in the background may take (ADR 0064): inside the 15 minutes a Durable Object's alarm
 * may run, with room for the checks before it and the records after it.
 */
export const BACKGROUND_CALL_TIMEOUT_MS = 12 * 60_000;
/** Most calls one owner may have in the background at once; one more runs within its request. */
export const MAX_BACKGROUND_CALLS = 20;
/** Longest a Code Mode run or function call takes in the background, within one attempt (ADR 0067). */
export const MAX_BACKGROUND_CODE_MS = 10 * 60_000;
/** Longest a function call takes within its request. */
export const MAX_REQUEST_FUNCTION_MS = 120_000;
/** A call sent longer ago than this was lost with its runtime: longer than any call may take. */
export const CALL_LOST_AFTER_MS = 15 * 60_000;

/** Most upstream connections one owner may hold. */
export const MAX_CONNECTIONS_PER_OWNER = 50;
/** Most policy rules one owner may hold. */
export const MAX_POLICIES_PER_OWNER = 200;
/** Most live (pending, unexpired) approval requests one owner may have waiting. */
export const MAX_PENDING_APPROVALS_PER_OWNER = 100;
/** Most of them one client may have waiting, so one agent in a loop leaves room for the others. */
export const MAX_PENDING_APPROVALS_PER_CLIENT = 50;

/** Connections the owners in `scope` hold (one tenant, or every tenant of one service owner). */
export async function countConnections(db: SqlDatabase, scope: OwnerScope): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM upstream_connections WHERE ${scope.sql}`)
    .bind(...scope.params)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Why the client may not leave another approval request waiting, or null when it may. */
export async function pendingApprovalsFull(
  db: SqlDatabase,
  owner: string,
  clientId: string,
  now: number,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(requester_client_id = ?), 0) AS own FROM approvals
       WHERE owner = ? AND status = 'pending' AND expires_at > ?`,
    )
    .bind(clientId, owner, now)
    .first<{ n: number; own: number }>();
  if ((row?.own ?? 0) >= MAX_PENDING_APPROVALS_PER_CLIENT) {
    return `${MAX_PENDING_APPROVALS_PER_CLIENT} approval requests of this client are already waiting for a decision`;
  }
  if ((row?.n ?? 0) >= MAX_PENDING_APPROVALS_PER_OWNER) {
    return `${MAX_PENDING_APPROVALS_PER_OWNER} approval requests are already waiting for a decision`;
  }
  return null;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/**
 * Largest number of tool calls one owner may start in {@link TOOL_CALL_WINDOW_MS}. The window is
 * short, so a burst over it waits seconds, inside its own request ({@link CALL_WAIT_MS}).
 */
export const TOOL_CALLS_PER_WINDOW = 30;
export const TOOL_CALL_WINDOW_MS = 10_000;
/** Daily call budget: most tool calls one owner may start per UTC day (one every 4 s, all day). */
export const TOOL_CALLS_PER_DAY = 20_000;
/**
 * Longest a call waits for room in the short window before it is refused. With an upstream's own 30 s
 * deadline it stays under the 60 s many MCP clients wait for an answer.
 */
export const CALL_WAIT_MS = 25_000;
/** Most calls of one owner waiting in one runtime instance; more are refused at once. */
export const MAX_WAITING_CALLS = 100;
/**
 * Largest number of federated completions (`completion/complete` proxied to an upstream) one owner
 * may start per minute. Hosts send one per keystroke, so it is generous and separate from tool calls.
 */
export const COMPLETIONS_PER_MINUTE = 300;
/** Daily budget of federated completions per owner. */
export const COMPLETIONS_PER_DAY = 20_000;
/** Largest number of management API changes (any method but GET/HEAD) one owner may make per minute. */
export const API_MUTATIONS_PER_MINUTE = 30;
/** The account page may verify a project of twenty repositories twice, before showing and saving it. */
export const SWARM_REPOSITORY_LOOKUPS_PER_MINUTE = 60;
export const SWARM_REPOSITORY_LOOKUPS_PER_DAY = 1_000;
/** Upstream OAuth authorizations one owner may start per hour; each start may contact a third party. */
export const OAUTH_STARTS_PER_HOUR = 30;
/**
 * Requests one client address may send per minute to the unauthenticated OAuth callback routes
 * (opening the callback, pressing confirm). One authorization needs two.
 */
export const OAUTH_CALLBACKS_PER_MINUTE = 20;
/**
 * Requests one client address may send per minute to the unauthenticated enterprise token endpoint.
 * An enterprise client presents one ID-JAG per five-minute access token, so this leaves wide room.
 */
export const EMA_TOKEN_REQUESTS_PER_MINUTE = 60;
/**
 * Deliveries one inbound webhook receiver (ADR 0044) accepts per minute, keyed by its public id:
 * anyone can reach the route, and each accepted delivery costs D1 writes.
 */
export const API_WEBHOOKS_PER_MINUTE = 120;
/**
 * `subscriptions/listen` streams one owner may open per hour, counted in the database across every
 * runtime instance. A stream lasts up to about 20 minutes, so this bounds an owner to about 10 open
 * streams across instances; one client re-listening on 4 streams uses 12 an hour.
 */
export const LISTEN_OPENS_PER_HOUR = 30;
/**
 * Requests to the artifact transfer routes (`PUT`/`GET /api/v1/artifact-transfers/{id}`) one owner's
 * intents may make per minute, counted once the intent is verified. Each request reads storage, so a
 * leaked download intent cannot be replayed without bound within its five minutes.
 */
export const ARTIFACT_TRANSFERS_PER_MINUTE = 60;
/** Daily budget of artifact transfer requests per owner. */
export const ARTIFACT_TRANSFERS_PER_DAY = 5_000;
/** Daily budget of management API changes per owner. */
export const API_MUTATIONS_PER_DAY = 1_000;
/**
 * `mcp_refresh_catalog` calls one owner may start per minute. A bucket of its own, so an agent that
 * refreshes in a loop spends only its refreshes, never the management budget a person needs to set
 * a control.
 */
export const CATALOG_REFRESHES_PER_MINUTE = 10;
/** Daily budget of `mcp_refresh_catalog` calls per owner; it also bounds the job rows they create. */
export const CATALOG_REFRESHES_PER_DAY = 300;
/**
 * Observability queries (`/api/v1/observability` routes and `observability_*` tools) one owner may
 * make per minute. Each aggregates over a window of the owner's audit rows, so an agent polling in a
 * loop is bounded; a bucket of its own, so it never spends tool calls or management changes.
 */
export const OBSERVABILITY_QUERIES_PER_MINUTE = 60;
/** Daily budget of observability queries per owner. */
export const OBSERVABILITY_QUERIES_PER_DAY = 5_000;
/**
 * Capability searches and routing decisions (`capabilities_search`, `decisions_route`,
 * `decisions_test` and their REST twins) one owner may make per minute. Each gathers the caller's
 * whole candidate set (several queries), so a bucket of its own bounds an agent routing in a loop
 * without spending tool calls or management changes.
 */
export const DECISION_QUERIES_PER_MINUTE = 60;
/** Daily budget of capability searches and routing decisions per owner. */
export const DECISION_QUERIES_PER_DAY = 5_000;

/** Days an audit event (and any recorded payload) is kept before the purge removes it. */
export const DEFAULT_AUDIT_RETENTION_DAYS = 90;
/** Days a REST call history row (and its opt-in payload) is kept before the scheduled purge removes it. */
export const DEFAULT_API_HISTORY_RETENTION_DAYS = 30;
/** Bounds for a configured REST call history retention (`API_VAULT_HISTORY_RETENTION_DAYS`). */
export const MIN_API_HISTORY_RETENTION_DAYS = 1;
export const MAX_API_HISTORY_RETENTION_DAYS = 90;
/** Bounds for a configured audit retention. */
export const MIN_AUDIT_RETENTION_DAYS = 1;
export const MAX_AUDIT_RETENTION_DAYS = 3_650;
/**
 * Days a diagnostic audit row (an operational check that decides nothing, see `DIAGNOSTIC_ACTIONS`)
 * is kept; purged independently of, and never longer than, the audit retention.
 */
export const DEFAULT_DIAGNOSTIC_RETENTION_DAYS = 7;

/**
 * Window in which repeated refusals of one kind (a full rate limit window, separation of duties for
 * one client) are audited once, so a flood of refused requests cannot turn into a flood of writes.
 */
export const REFUSAL_AUDIT_WINDOW_MS = MINUTE_MS;

/**
 * Most statements one purge run issues, kept under the 50-queries-per-invocation limit of D1 on the
 * Workers Free plan, with room for the schema check: 2 per audit round (events of both retentions in
 * one statement, then payloads), 1 per counter round.
 */
export const PURGE_AUDIT_ROUNDS = 15;
export const PURGE_COUNTER_ROUNDS = 5;

/**
 * Worst-case D1 queries (a batch counted as one, as Workers counts them) of one batch item, measured
 * on the REST path and pinned in `gateway-api-vault-batch.test.ts`: a read costs 14, an item a
 * person must approve 15 (the hold), and an item sent with its `approvalId` up to 19 (the approved
 * write rechecks the approval and the operation before it sends).
 */
export const BATCH_ITEM_QUERIES = 15;
/**
 * The same for a database read, which checks its authorization again as it is sent, and also
 * opens and closes its log entry (ADR 0094): 22 for a call and 25 with its `approvalId`, pinned in
 * `database.test.ts`.
 */
export const BATCH_DATABASE_ITEM_QUERIES = 22;
export const BATCH_DATABASE_APPROVED_ITEM_QUERIES = 25;

/**
 * The allowance of one tool call: the MCP handshake (initialize and its notification), the SDK's
 * standalone stream GET and the `tools/call` request, each following at most 2 redirects. With a
 * DNS-over-HTTPS A and AAAA lookup per hop that is at most 4 x 3 x 3 = 36 outbound fetches. Renewing
 * an expiring OAuth grant first adds one token request (redirects refused, 3 fetches), and revoking
 * a grant renewed while its connection was deleted one more (3 fetches): 42 at worst, inside the 50
 * external subrequests Workers Free allows one invocation. Every request counts, so a client that
 * sends one more (for example a version probe before the handshake) has its `tools/call` refused
 * and the call fails closed with `budget_exceeded`; it is never sent past the allowance. A 2026-era
 * upstream needs fewer: `server/discover` and the call, or a re-list and repeated call when the tool
 * needs `Mcp-Param-*` headers.
 *
 * A stored era that no longer answers costs one refused handshake or discovery. When the upstream
 * answered it directly, without a redirect, the allowance grows by that one request
 * (`eraTracking`), so the stale era never refuses a call that would otherwise fit: the refused
 * request adds 3 fetches (45 at worst), and a session opened in the legacy era after a refusal sends
 * no standalone stream GET. The era that worked is stored at once, so only the first call after the
 * upstream changed pays the extra request.
 */
export const CALL_MAX_REQUESTS = 4;
export const CALL_MAX_REDIRECTS = 2;

/**
 * Text of one MCP tool answer (UTF-8 bytes) returned whole to a model; a longer one is cut with a
 * marker. About 16,000 tokens, far below the hard cap on what an upstream may send
 * (`UPSTREAM_MAX_RESULT_BYTES`, 2 MiB by default).
 */
export const MCP_RESULT_MAX_BYTES = 64 * 1024;
/** How much of a cut answer is shown, with room for the marker and JSON escaping. */
export const MCP_RESULT_PREVIEW_BYTES = 24 * 1024;
