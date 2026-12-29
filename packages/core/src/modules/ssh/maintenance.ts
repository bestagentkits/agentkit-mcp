import type { SqlDatabase } from '../../store/sql.js';
import { DEFAULT_AUDIT_RETENTION_DAYS } from '../gateway/limits.js';
import type { ModuleServices } from '../module.js';

export async function expire(db: SqlDatabase, owner: string, issuer: string, now = Date.now()) {
  await db.batch([
    db
      .prepare(`UPDATE ssh_jobs SET status=CASE WHEN sent IS NULL THEN 'expired' ELSE 'outcome_unknown' END,
 code=CASE WHEN sent IS NULL THEN 'expired' ELSE 'outcome_unknown' END,finished=?
 WHERE owner=? AND issuer=? AND deadline<=? AND finished IS NULL`)
      .bind(now, owner, issuer, now),
    db
      .prepare('UPDATE ssh_grants SET revoked=1 WHERE owner=? AND issuer=? AND expires<=? AND revoked=0')
      .bind(owner, issuer, now),
  ]);
}

export async function collectSsh(services: ModuleServices, now: number) {
  const { db, artifactStorage, config } = services;
  if (!db) return;
  await db.batch([
    db.prepare('DELETE FROM ssh_nonces WHERE expires<=?').bind(now),
    db.prepare('DELETE FROM ssh_pairings WHERE expires<=?').bind(now),
    db.prepare("DELETE FROM ssh_runners WHERE status='pending' AND last_seen<?").bind(now - 600000),
    db
      .prepare(`UPDATE ssh_jobs SET status=CASE WHEN sent IS NULL THEN 'expired' ELSE 'outcome_unknown' END,
 code=CASE WHEN sent IS NULL THEN 'expired' ELSE 'outcome_unknown' END,finished=? WHERE deadline<=? AND finished IS NULL`)
      .bind(now, now),
    db.prepare('UPDATE ssh_jobs SET plan=NULL,answer=NULL WHERE finished<? AND plan IS NOT NULL').bind(now - 3600000),
    db
      .prepare('DELETE FROM ssh_jobs WHERE finished<?')
      .bind(now - (config.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS) * 86400000),
  ]);
  if (!artifactStorage) return;
  const { results } = await db
    .prepare('SELECT object_key FROM ssh_files WHERE expires<=? LIMIT 50')
    .bind(now)
    .all<{ object_key: string }>();
  if (!results.length) return;
  const keys = results.map((x) => x.object_key);
  await artifactStorage.delete(keys);
  await db
    .prepare(`DELETE FROM ssh_files WHERE object_key IN (${keys.map(() => '?').join(',')})`)
    .bind(...keys)
    .run();
}
