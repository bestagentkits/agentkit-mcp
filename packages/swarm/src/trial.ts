import { jwtVerify } from 'jose';
import { z } from 'zod/v4';
import { isTerminalRunState, type RunRequest, type RunState, reviewReserve } from './contracts.js';
import { type Result, refuse } from './errors.js';
import type { SyncSql } from './ports.js';
import { WORKSPACE_PRICE_VERSION } from './prices.js';

const amount = z.number().int().nonnegative();
const id = z.string().min(1).max(128);
export const TRIAL_STEPS = [10, 25, 50, 100] as const;
/** Operator input only. A run cannot set a profile or select a different database. */
export const TrialProfileSchema = z
  .strictObject({
    version: z.literal(1),
    environment: z.literal('staging'),
    trialId: id,
    operator: id,
    owner: id,
    clientId: id,
    grantId: id,
    fixtures: z
      .array(
        z.strictObject({
          repository: id,
          repositoryId: amount.positive(),
          baseSha: z.string().regex(/^[0-9a-f]{40}$/),
        }),
      )
      .min(1)
      .max(30),
    imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    provider: z.literal('deepseek'),
    model: z.literal('deepseek-flash'),
    priceVersion: z.literal(WORKSPACE_PRICE_VERSION),
    start: amount,
    expires: amount,
    /** Optional, explicitly signed staging setup allowance. It never changes the spend ceiling. */
    setupMs: amount.max(300000).optional(),
    slots: z.union([z.literal(10), z.literal(25), z.literal(50), z.literal(100)]),
    gatewayMicros: amount.max(500_000_000),
    ownerMicros: amount.max(500_000_000),
    clientMicros: amount,
    repoMicros: amount,
    perRunMicros: amount.max(3_000_000),
    spendMicros: amount.max(200_000_000),
    cleanupMicros: amount,
  })
  .refine(
    (p) =>
      p.expires > p.start && p.expires - p.start <= 3_600_000 + (p.setupMs ?? 0) && p.cleanupMicros <= p.spendMicros,
  );
export type TrialProfile = z.infer<typeof TrialProfileSchema>;
export interface TrialAuthority {
  /** Supplied by the trusted operator's staging deployment, never from the submitted body. */
  profile: TrialProfile;
  imageDigest: string;
  /** Recheck current policy and revocation. Fail closed when the grant cannot be validated. */
  active: (binding: Readonly<TrialProfile>) => boolean;
}

/** For an isolated staging operator only. Pin the verifying key outside the untrusted
 * environment and reserve the daily allowances under the unique trial ID before signing.
 * Reopening the same database is safe. No signing or grant issuance is exposed here. */
export async function verifyTrialGrant(input: {
  token: string;
  publicKey: CryptoKey;
  operator: string;
  trialId: string;
  imageDigest: string;
  now: number;
  authorized: (profile: Readonly<TrialProfile>) => boolean;
}): Promise<TrialAuthority> {
  if (input.publicKey.type !== 'public' || !Number.isSafeInteger(input.now)) throw new Error('Invalid trial verifier');
  const { payload } = await jwtVerify(input.token, input.publicKey, {
    algorithms: ['ES256'],
    issuer: 'agentkit-swarm-staging',
    audience: 'swarm-trial-v1',
    subject: input.operator,
    requiredClaims: ['exp', 'nbf', 'jti'],
    currentDate: new Date(input.now),
  });
  const p = TrialProfileSchema.parse(payload.profile);
  if (
    p.operator !== input.operator ||
    payload.jti !== input.trialId ||
    p.trialId !== input.trialId ||
    p.imageDigest !== input.imageDigest ||
    p.start !== Number(payload.nbf) * 1000 ||
    p.expires !== Number(payload.exp) * 1000 ||
    !input.authorized(structuredClone(p))
  )
    throw new Error('Trial grant mismatch');
  const original = JSON.stringify(p);
  return {
    profile: p,
    imageDigest: p.imageDigest,
    active: (binding) => JSON.stringify(binding) === original && input.authorized(binding),
  };
}

interface Balance {
  settled: number;
  pending: number;
  stopped: number;
}
interface Ticket {
  id: string;
  body: string;
  deadline: number;
}
const limit = (reason: string) => refuse('limit_reached', reason);
const funds = (reason: string) => refuse('budget_exhausted', reason);

/**
 * One isolated coordinator database for all teams in one authorized measurement window.
 * Every check here runs INSIDE the same transaction as the coordinator mutation. Persist
 * the pool ceiling across process loss and day boundaries. No live gateway flag can raise it.
 */
export class TrialPool {
  private readonly profile: TrialProfile;
  constructor(
    private readonly sql: SyncSql,
    private readonly authority: TrialAuthority,
  ) {
    const p = TrialProfileSchema.parse(authority.profile);
    this.profile = p;
    const body = JSON.stringify(p);
    sql.transaction(() => {
      sql.all(
        'CREATE TABLE IF NOT EXISTS trial_profile (id INTEGER PRIMARY KEY, binding TEXT NOT NULL, stopped INTEGER NOT NULL, settled INTEGER NOT NULL, pending INTEGER NOT NULL)',
      );
      const [pin] = sql.all<{ binding: string }>('SELECT binding FROM trial_profile WHERE id=1');
      if (pin && pin.binding !== body) throw new Error('This database already belongs to different trial terms');
      if (!pin) {
        if (sql.all('SELECT 1 FROM swarm_run LIMIT 1').length) throw new Error('A trial needs its own empty database');
        sql.all('INSERT INTO trial_profile VALUES(1,?,0,0,0)', body);
      }
      sql.all('CREATE TABLE IF NOT EXISTS trial_queue(id TEXT UNIQUE, body TEXT NOT NULL, deadline INTEGER NOT NULL)');
      sql.all(`CREATE TRIGGER IF NOT EXISTS trial_hold AFTER INSERT ON swarm_call BEGIN
        UPDATE trial_profile SET pending=pending+NEW.reserved WHERE id=1;
      END`);
      sql.all(`CREATE TRIGGER IF NOT EXISTS trial_settle AFTER UPDATE OF state, actual ON swarm_call BEGIN
        UPDATE trial_profile SET
          pending=pending-(CASE WHEN OLD.state IN ('held','unknown') THEN OLD.reserved ELSE 0 END)
                         +(CASE WHEN NEW.state IN ('held','unknown') THEN NEW.reserved ELSE 0 END),
          settled=settled-OLD.actual+NEW.actual,
          stopped=MAX(stopped,NEW.actual>NEW.reserved) WHERE id=1;
      END`);
    });
  }
  balance() {
    const [row] = this.sql.all<Balance>('SELECT settled,pending,stopped FROM trial_profile WHERE id=1');
    if (!row) throw new Error('Missing trial accounting');
    return row;
  }
  stop() {
    this.sql.all('UPDATE trial_profile SET stopped=1');
    this.sql.all('DELETE FROM trial_queue');
  }
  allowed(now: number): boolean {
    const p = this.profile;
    if (now < p.start || now >= p.expires || this.balance().stopped || this.authority.imageDigest !== p.imageDigest)
      return false;
    try {
      return this.authority.active(structuredClone(p)) === true;
    } catch {
      return false;
    }
  }
  reserve(now: number, worst: number): Result<object> {
    if (!this.allowed(now)) return refuse('access_revoked', 'The trial is no longer authorized');
    const { settled, pending } = this.balance();
    return settled + pending + worst + this.profile.cleanupMicros <= this.profile.spendMicros
      ? { ok: true }
      : funds('The trial cannot fund this operation and cleanup');
  }
  admit(r: RunRequest, now: number, body: string): Result<object> {
    const p = this.profile;
    const { owner, clientId, grantId } = r.principal;
    const cap = r.budget.capMicros;
    if (!this.allowed(now)) return refuse('access_revoked', 'The trial is not active');
    if (
      p.owner !== owner ||
      p.clientId !== clientId ||
      p.grantId !== grantId ||
      r.profile !== 'coding' ||
      r.model.provider !== p.provider ||
      r.model.model !== p.model ||
      r.model.credentialId ||
      r.privacy !== 'standard' ||
      r.github ||
      r.inputs ||
      r.tools ||
      r.agentkitMcp ||
      r.capabilities.some((c) => c !== 'sandbox.exec' && c !== 'repo.read') ||
      r.assignments.some(
        (a) =>
          a.checkpoint ||
          ((a.id !== r.closing?.assignmentId || a.target) &&
            !p.fixtures.some(
              (f) =>
                f.repository === a.target?.repository &&
                f.repositoryId === a.target.repositoryId &&
                f.baseSha === a.target.baseSha,
            )),
      ) ||
      r.createdAt < p.start ||
      r.createdAt > now ||
      r.deadlineAt > p.expires ||
      // Reject early deletion instead of extending a submitted retention policy.
      r.expiresAt <= p.expires ||
      r.authorityUntil <= now ||
      r.budget.priceVersion !== p.priceVersion ||
      cap === null ||
      cap <= 0 ||
      cap > p.perRunMicros ||
      r.limits.maxConcurrent > 3 ||
      r.limits.maxTurns > 200 ||
      r.limits.maxAttempts > 2 ||
      r.assignments.length - (r.closing ? 1 : 0) > 10
    )
      return refuse('capability_denied', 'Trial scope, grant, limits or pinned fixture mismatch');
    if (r.assignments.length > 1) {
      const required = reviewReserve({ capMicros: cap, runMs: r.deadlineAt - r.createdAt });
      if (!r.closing || r.closing.reserveMicros < required.reserveMicros || r.closing.reserveMs < required.reserveMs)
        return refuse('invalid_request', 'Preserve the closing review reserve');
    }
    this.sql.all('DELETE FROM trial_queue WHERE deadline<=?', now);
    // Only trusted synthetic fixture requests may enter this short-lived queue.
    const [ticket] = this.sql.all<Ticket>('SELECT * FROM trial_queue WHERE id=?', r.runId);
    if (ticket && ticket.body !== body) return refuse('idempotency_conflict', 'Trial queue entry changed');
    const rows = this.sql.all<{
      state: RunState;
      purged: number;
      cap: number;
      open: number;
      spent: number;
    }>(`SELECT r.state,r.purged,r.cap,
      SUM(CASE WHEN c.state IN ('held','unknown') THEN 1 ELSE 0 END) + EXISTS (SELECT 1 FROM swarm_outbox o WHERE o.run_id=r.run_id AND o.kind='terminate') AS open, COALESCE(SUM(c.actual),0) AS spent
      FROM swarm_run r LEFT JOIN swarm_call c ON c.run_id=r.run_id GROUP BY r.run_id`);
    let occupied = 0,
      used = 0;
    for (const row of rows) {
      // Older databases may have purged an active run before its terminal transition.
      // Its actual charges still count, and unresolved receipts or teardown retain the slot.
      if ((row.purged || isTerminalRunState(row.state)) && !row.open) used += row.spent;
      else {
        occupied++;
        used += Math.max(row.cap, row.spent);
      }
    }
    const [first] = this.sql.all<{ id: string }>('SELECT id FROM trial_queue ORDER BY rowid LIMIT 1');
    if (occupied >= p.slots || (first && first.id !== r.runId)) {
      if (!ticket) {
        const [q] = this.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM trial_queue');
        if (!q || q.n >= p.slots) return limit('Trial queue full');
        this.sql.all(
          'INSERT INTO trial_queue VALUES(?,?,?)',
          r.runId,
          body,
          Math.min(r.deadlineAt, r.authorityUntil, now + 60_000),
        );
      }
      return limit('Queued for a trial slot. Retry the same request within one minute');
    }
    this.sql.all('DELETE FROM trial_queue WHERE id=?', r.runId);
    if (used + cap > Math.min(p.gatewayMicros, p.ownerMicros, p.clientMicros, p.repoMicros))
      return funds('Insufficient trial allowance for the full run hold');
    return this.reserve(now, 1);
  }
}
