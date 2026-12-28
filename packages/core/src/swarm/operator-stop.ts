import * as z from 'zod/v4';
import { AuditWriteError, recordDurably, sqlAuditSink } from '../audit/audit.js';
import type { SqlDatabase } from '../store/sql.js';
import type { SwarmService } from './service.js';
import { stopRunsStatements } from './store.js';

const grant = z.strictObject({
  kind: z.literal('swarm_operator'),
  operatorId: z.uuid(),
  owner: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  requestId: z.uuid(),
  version: z.number().int().nonnegative().lt(Number.MAX_SAFE_INTEGER),
  expiresAt: z.number().int().positive(),
});
const command = z.discriminatedUnion('action', [
  grant.omit({ version: true }).extend({ action: z.literal('status') }),
  grant.extend({ action: z.literal('stop'), reason: z.enum(['incident', 'spending_risk', 'access_lost']) }),
  grant.extend({ action: z.literal('release'), reason: z.literal('reviewed') }),
]);

type Receipt = { version: number; stopped_at: number | null; operator_id: string; reason: string };
type Denial = 'not_authorized' | 'version_conflict' | 'idempotency_conflict';
type Outcome = { ok: false; code: Denial } | { ok: true; replayed: boolean; version: number; stoppedAt: number | null };

/**
 * Internal only. No production caller or default verifier. A trusted backend must authenticate
 * the human operator and authorize this exact command, including the target and reason. Neither
 * the proof nor a gateway Principal is ever used as the command.
 */
export function createOperatorStopService({
  db,
  swarm,
  now,
  verify,
}: {
  db: SqlDatabase;
  swarm: Pick<SwarmService, 'endStopped'>;
  now: () => number;
  verify?: (proof: unknown) => Promise<unknown>;
}) {
  const audit = sqlAuditSink(db);
  async function deny(code: Denial, grant?: z.infer<typeof command>): Promise<Outcome> {
    await recordDurably(db, audit, undefined, {
      action: grant ? `swarm.operator.${grant.action}` : 'swarm.operator.control',
      target: grant?.owner,
      outcome: 'denied',
      detail: grant
        ? {
            operatorId: grant.operatorId,
            requestId: grant.requestId,
            ...('version' in grant && { version: grant.version }),
            reason: code,
          }
        : { reason: code },
    });
    return { ok: false, code };
  }

  return async (proof: unknown): Promise<Outcome> => {
    let verified: unknown;
    try {
      verified = await verify?.(proof);
    } catch {
      return deny('not_authorized');
    }
    const parsed = command.safeParse(verified);
    if (!parsed.success) return deny('not_authorized');
    const verifiedCommand = parsed.data;
    const { owner, operatorId, requestId, expiresAt } = verifiedCommand;
    if (expiresAt <= now()) return deny('not_authorized', verifiedCommand);
    if (verifiedCommand.action === 'status') {
      // Never offer guesses about the next version or expose the identity of an earlier operator.
      const latest = await db
        .prepare('SELECT version, stopped_at FROM swarm_operator_stops WHERE owner = ? ORDER BY version DESC LIMIT 1')
        .bind(owner)
        .first<Pick<Receipt, 'version' | 'stopped_at'>>();
      if (expiresAt <= now()) return deny('not_authorized', verifiedCommand);
      const version = latest?.version ?? 0;
      await recordDurably(db, audit, undefined, {
        action: 'swarm.operator.status',
        outcome: 'success',
        target: owner,
        detail: { operatorId, requestId, version },
      });
      return { ok: true, replayed: false, version, stoppedAt: latest?.stopped_at ?? null };
    }
    const { action, version, reason } = verifiedCommand;
    const stop = action === 'stop';
    const next = version + 1;

    // Receipts are immutable. A duplicate gets the original answer, even after a later release.
    async function conflict(): Promise<Outcome | null> {
      const current = await db
        .prepare('SELECT version, stopped_at FROM swarm_operator_stops WHERE owner = ? ORDER BY version DESC LIMIT 1')
        .bind(owner)
        .first<Pick<Receipt, 'version' | 'stopped_at'>>();
      const prior = await db
        .prepare(
          'SELECT version, stopped_at, operator_id, reason FROM swarm_operator_stops WHERE owner = ? AND request_id = ?',
        )
        .bind(owner, requestId)
        .first<Receipt>();
      if (expiresAt <= now()) return deny('not_authorized', verifiedCommand);
      if (prior) {
        if (
          prior.operator_id !== operatorId ||
          prior.version !== next ||
          prior.reason !== reason ||
          (prior.stopped_at !== null) !== stop
        )
          return deny('idempotency_conflict', verifiedCommand);
        // A crash after commit may have lost the runtime notification. Only already marked
        // runs are reconciled, so a replay after release cannot cancel fresh work.
        if (stop) await swarm.endStopped(owner);
        return { ok: true, replayed: true, version: prior.version, stoppedAt: prior.stopped_at };
      }
      if ((current?.version ?? 0) !== version || (current?.stopped_at != null) === stop)
        return deny('version_conflict', verifiedCommand);
      return null;
    }

    const existing = await conflict();
    if (existing) return existing;
    const at = now();
    const stoppedAt = stop ? at : null;
    const evidence = audit.evidence?.(undefined, {
      action: `swarm.operator.${action}`,
      outcome: 'success',
      target: owner,
      detail: { operatorId, requestId, version: next, reason },
    });
    if (!evidence?.length) throw new AuditWriteError(false);
    // The unique (owner, version) is the compare-and-set. A race on that or the request ID
    // rolls back the entire batch, including the same revocations used by the owner's stop.
    try {
      await db.batch([
        db
          .prepare(`INSERT INTO swarm_operator_stops
          (owner, version, operator_id, request_id, reason, stopped_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .bind(owner, next, operatorId, requestId, reason, stoppedAt, at),
        ...(stop ? stopRunsStatements(db, { owner, by: operatorId }, at) : []),
        ...evidence,
      ]);
    } catch {
      const raced = await conflict();
      if (raced) return raced;
      throw new AuditWriteError(false);
    }
    if (stop) await swarm.endStopped(owner);
    return { ok: true, replayed: false, version: next, stoppedAt };
  };
}
