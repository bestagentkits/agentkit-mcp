import type { AuditSink } from '../../audit/audit.js';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { SqlDatabase } from '../../store/sql.js';
import type { CatalogRevision, ChangeFeed, ListenAdmission } from '../module.js';
import { auditRateLimited, type RateLimiter, type RateLimitRules } from './rate-limit.js';

/**
 * The owner's change counters (`catalog_revisions`, kept by triggers), read with one primary-key
 * lookup. An owner with no row yet has never changed anything, which reads as all zeros.
 */
export async function readCatalogRevision(db: SqlDatabase, owner: string): Promise<CatalogRevision> {
  const row = await db
    .prepare('SELECT tools, prompts, resources FROM catalog_revisions WHERE owner = ?')
    .bind(owner)
    .first<CatalogRevision>();
  return { tools: row?.tools ?? 0, prompts: row?.prompts ?? 0, resources: row?.resources ?? 0 };
}

/** What admitting a listen stream needs: the owner's rate limiter, its rules and the audit sink. */
export interface ListenAdmissionDeps {
  rateLimiter: RateLimiter;
  rules: RateLimitRules;
  audit: AuditSink;
}

/**
 * The gateway's change feed: offered to a principal holding `mcp:discover`, the scope behind every
 * list the owner's stored state shapes. Anonymous callers and skills-only tokens get none, so they
 * never learn when the owner changes anything. The counters read are the principal's own tenant's
 * (a service principal's client, never its owner's).
 *
 * Opening a stream is charged to the owner's `listen` rate limit, under the same key as every other
 * per-owner limit (all clients of one service owner together), so streams stay bounded across
 * runtime instances. Admission costs one query per rule of the bucket (one by default).
 */
export function gatewayChangeFeed(
  db: SqlDatabase | undefined,
  principal: Principal | undefined,
  admission?: ListenAdmissionDeps,
): ChangeFeed | undefined {
  if (!db || !principal || !hasScope(principal, SCOPES.mcpDiscover)) return undefined;
  const owner = principal.subject;
  return {
    revision: () => readCatalogRevision(db, owner),
    ...(admission
      ? {
          admitQueries: admission.rules.listen.length,
          async admit(): Promise<ListenAdmission> {
            const queries = admission.rules.listen.length;
            const decision = await admission.rateLimiter.checkAndConsume(rateLimitKey(principal), 'listen');
            if (decision.ok) return { ok: true, queries };
            await auditRateLimited(admission.audit, principal, 'gateway.listen', decision);
            return { ok: false, queries, retryAfter: decision.retryAfter };
          },
        }
      : {}),
  };
}
