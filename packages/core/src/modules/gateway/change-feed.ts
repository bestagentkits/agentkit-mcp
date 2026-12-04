import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { SqlDatabase } from '../../store/sql.js';
import type { CatalogRevision, ChangeFeed } from '../module.js';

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

/**
 * The gateway's change feed: offered to a principal holding `mcp:discover`, the scope behind every
 * list the owner's stored state shapes. Anonymous callers and skills-only tokens get none, so they
 * never learn when the owner changes anything.
 */
export function gatewayChangeFeed(
  db: SqlDatabase | undefined,
  principal: Principal | undefined,
): ChangeFeed | undefined {
  if (!db || !principal || !hasScope(principal, SCOPES.mcpDiscover)) return undefined;
  const owner = principal.subject;
  return { revision: () => readCatalogRevision(db, owner) };
}
