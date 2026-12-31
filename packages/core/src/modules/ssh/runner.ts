import * as z from 'zod/v4';
import { fromB64url, parsePublicKey, verifyEd25519 } from '../../apivault/device/device-crypto.js';
import { sha256Hex } from '../../skillx/skill-tree.js';
import { encodeFile, loadFile, storeFile } from './files.js';
import type { Plan } from './jobs.js';
import {
  activeGrant,
  actor,
  type Ctx,
  cancelWhere,
  check,
  id,
  type Job,
  limited,
  makeId,
  type Runner,
  targetSchema,
} from './model.js';

/** A job queued on a standing approval leaves only while the owner has not taken that approval back. */
const stillPreapproved = `(preapproval IS NULL OR EXISTS(SELECT 1 FROM ssh_preapprovals a
 WHERE a.id=ssh_jobs.preapproval AND a.revoked IS NULL))`;
const claim = z.strictObject({ jobId: id, digest: z.string().regex(/^[0-9a-f]{64}$/) });
const report = claim.extend({
  status: z.enum(['succeeded', 'failed', 'outcome_unknown', 'cancelled']),
  code: z
    .enum([
      'binary_file',
      'connection_failed',
      'create_conflict',
      'expired',
      'file_integrity_failed',
      'helper_failed',
      'host_key_changed',
      'os_mismatch',
      'restart_not_authorized',
      'invalid_range',
      'invalid_request',
      'path_denied',
      'policy_denied',
      'read_failed',
      'session_failed',
      'target_denied',
      'unreachable',
      'unsupported_capability',
      'version_conflict',
      'write_failed',
      'outcome_unknown',
      'cancelled',
    ])
    .optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  file: z.strictObject({ data: z.string().max(1398104), sha256: claim.shape.digest }).optional(),
});
const pairing = z
  .strictObject({ code: id, targets: z.array(targetSchema).min(1).max(64) })
  .refine((x) => new Set(x.targets.map((t) => t.targetId)).size === x.targets.length);
export const runnerSchemas = {
  pair: pairing,
  poll: z.strictObject({}),
  confirm: claim,
  heartbeat: claim,
  result: report,
};
export const operations = ['pair', 'poll', 'confirm', 'heartbeat', 'result'] as const;

async function proof(req: Request, op: string) {
  const get = (name: string) => req.headers.get(`x-ssh-${name}`) ?? '';
  const time = get('time'),
    nonce = get('nonce'),
    key = get('key'),
    signature = get('signature');
  const pub = parsePublicKey(key);
  check(
    pub &&
      /^[0-9]{10}$/.test(time) &&
      Math.abs(Date.now() - Number(time) * 1000) < 60000 &&
      /^[a-zA-Z0-9_-]{22,96}$/.test(nonce) &&
      /^[a-zA-Z0-9_-]{86}$/.test(signature),
    'invalid_proof',
  );
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(await limited(req, op === 'result' ? 1600000 : 65536));
  const message = new TextEncoder().encode(['ak-ssh-v1', op, time, nonce, raw].join('\n'));
  check(await verifyEd25519(pub, message, fromB64url(signature)), 'invalid_proof');
  return { key, nonce: `${key}.${nonce}`, body: JSON.parse(raw) };
}

export async function runner(ctx: Ctx, op: string, req: Request) {
  const { key, nonce, body } = await proof(req, op);
  const { db, issuer } = ctx,
    now = Date.now();
  const mark = db.prepare('INSERT OR IGNORE INTO ssh_nonces(nonce,expires) VALUES (?,?)').bind(nonce, now + 125000);
  if (op === 'pair') {
    const { code, targets } = pairing.parse(body);
    const digest = await sha256Hex(code),
      runnerId = makeId();
    const pair = await db
      .prepare('SELECT owner FROM ssh_pairings WHERE digest=? AND issuer=? AND expires>?')
      .bind(digest, issuer, now)
      .first<{ owner: string }>();
    check(pair, 'invalid_pairing');
    const owner = pair.owner;
    await ctx.commit(
      { ...actor(owner, runnerId), kind: 'system' },
      { action: 'ssh.runner.paired', target: runnerId, outcome: 'success' },
      db
        .prepare(`INSERT OR IGNORE INTO ssh_runners(id,issuer,owner,public_key,status,targets,last_seen)
 SELECT ?,?,?,?,'pending',?,? WHERE EXISTS(SELECT 1 FROM ssh_pairings WHERE digest=? AND expires>?)
 AND (SELECT count(*) FROM ssh_runners WHERE owner=? AND issuer=? AND status!='revoked')<64`)
        .bind(runnerId, issuer, owner, key, JSON.stringify(targets), now, digest, now, owner, issuer),
      [db.prepare('DELETE FROM ssh_pairings WHERE digest=?').bind(digest)],
    );
    return { ok: true, runnerId };
  }
  const r = await db
    .prepare("SELECT * FROM ssh_runners WHERE public_key=? AND issuer=? AND status='active'")
    .bind(key, issuer)
    .first<Runner>();
  check(r, 'runner_unavailable');
  check((await mark.run()).meta.changes === 1, 'replayed_proof');
  if (op === 'poll') {
    z.strictObject({}).parse(body);
    if (now - r.last_seen > 30000)
      await db.prepare('UPDATE ssh_runners SET last_seen=? WHERE id=?').bind(now, r.id).run();
    const j = await db
      .prepare(
        `SELECT id AS jobId,digest FROM ssh_jobs WHERE runner=? AND status='queued'
 AND deadline>? AND ${stillPreapproved} AND ` +
          activeGrant +
          ' ORDER BY created LIMIT 1',
      )
      .bind(r.id, now, now)
      .first();
    return j ?? {};
  }
  const reported = op === 'result' ? report.parse(body) : undefined;
  const { jobId, digest } = reported ?? claim.parse(body);
  const j = await db
    .prepare(`SELECT * FROM ssh_jobs WHERE runner=? AND id=? AND digest=? AND issuer=? AND owner=? AND ${activeGrant}`)
    .bind(r.id, jobId, digest, issuer, r.owner, now)
    .first<Job>();
  if (op === 'heartbeat') return { cancel: j?.status !== 'dispatched' || j.deadline <= now };
  check(j, 'job_not_found', 404);
  const p = { ...actor(j.owner, j.client), grantId: j.oauth };
  if (op === 'confirm') {
    check(j.status === 'queued' && j.deadline > now, 'not_queued', 409);
    const plan = await ctx.open<Plan>(j, 'plan');
    let source: { data: string; sha256: string } | undefined;
    if (j.tool === 'ssh_upload_file') {
      const file = await loadFile(ctx, j.grant_id, j.oauth, String(plan.args.artifactId), 'upload');
      check(plan.sourceDigest === file.sha256, 'file_changed', 409);
      source = { data: encodeFile(file.data), sha256: file.sha256 };
    }
    // Poll carries no authority. Only this conditional, audited transition releases work.
    const sent = Date.now(),
      deadline = Math.min(sent + 60000, j.deadline);
    await ctx.commit(
      p,
      {
        action: 'ssh.dispatch',
        target: j.id,
        outcome: 'allowed',
        detail: {
          traceId: j.trace,
          runnerId: r.id,
          tool: j.tool,
          effect: j.effect,
          ...(j.preapproval ? { decision: 'preapproved', preapproval: j.preapproval } : {}),
        },
      },
      db
        .prepare(
          `UPDATE ssh_jobs SET status='dispatched',sent=?,deadline=? WHERE id=? AND runner=? AND digest=? AND status='queued' AND deadline>?
 AND (decision IS NOT NULL OR (effect='read' AND tool!='ssh_download_file')) AND ${stillPreapproved}
 AND (tool!='ssh_upload_file' OR EXISTS (SELECT 1 FROM ssh_files f WHERE f.id=? AND f.grant_id=ssh_jobs.grant_id AND f.oauth=ssh_jobs.oauth AND f.direction='upload' AND f.sha=? AND f.expires>?)) AND ${activeGrant}`,
        )
        .bind(
          sent,
          deadline,
          j.id,
          r.id,
          digest,
          sent,
          String(plan.args.artifactId ?? ''),
          plan.sourceDigest ?? '',
          sent,
          sent,
        ),
    );
    return {
      jobId,
      digest,
      targetId: j.target,
      tool: j.tool,
      hostKey: plan.hostKey,
      args: plan.args,
      source,
      deadline,
    };
  }
  const data = reported;
  check(data, 'invalid_request', 400);
  if (j.finished && j.sent && j.status === data.status) return { ok: true };
  check(j.deadline > now, 'expired', 409);
  check(j.sent && ['dispatched', 'cancel_requested'].includes(j.status), 'invalid_state', 409);
  check(!data.file || (j.tool === 'ssh_download_file' && data.status === 'succeeded'), 'unexpected_file');
  let result = data.result ?? {};
  check(new TextEncoder().encode(JSON.stringify(result)).length <= 131072, 'too_large', 413);
  if (j.tool === 'ssh_download_file' && data.status === 'succeeded') {
    check(data.file, 'missing_file');
    const bytes = Uint8Array.from(atob(data.file.data), (c) => c.charCodeAt(0));
    check((await sha256Hex(bytes)) === data.file.sha256, 'file_integrity_failed', 409);
    result = await storeFile(ctx, p, j.grant_id, bytes, j.id);
  }
  const upload =
    j.tool === 'ssh_upload_file' && data.status === 'succeeded' ? await ctx.open<Plan>(j, 'plan') : undefined;
  const replacing = upload?.args.mode === 'replace';
  const unverifiedChange =
    j.effect === 'write' &&
    data.status === 'succeeded' &&
    (result.verified !== true ||
      (j.tool === 'ssh_run_action'
        ? j.action_id?.startsWith('task.')
          ? result.before !== 'ready' || result.after !== 'verified'
          : result.after !== 'running' ||
            typeof result.before !== 'string' ||
            !['running', 'stopped', 'transitioning', 'failed'].includes(result.before)
        : !upload?.sourceDigest ||
          result.before !== (replacing ? 'present' : 'absent') ||
          result.after !== (replacing ? 'replaced' : 'created') ||
          result.sha256 !== upload.sourceDigest));
  const status =
    unverifiedChange || (j.effect === 'write' && data.status === 'cancelled') ? 'outcome_unknown' : data.status;
  const code = status === 'outcome_unknown' ? 'outcome_unknown' : (data.code ?? null);
  const suspend =
    code === 'host_key_changed'
      ? [
          db
            .prepare("UPDATE ssh_runners SET status='suspended' WHERE id=? AND issuer=? AND owner=?")
            .bind(r.id, issuer, r.owner),
          db
            .prepare('UPDATE ssh_grants SET revoked=1 WHERE runner=? AND issuer=? AND owner=?')
            .bind(r.id, issuer, r.owner),
          db.prepare(cancelWhere('runner=? AND issuer=? AND owner=?')).bind(now, r.id, issuer, r.owner),
        ]
      : [];
  // Keep only bounded vocabulary in long-lived receipts. Raw observations expire with the answer.
  const state = z.enum([
    'running',
    'stopped',
    'transitioning',
    'failed',
    'created',
    'absent',
    'present',
    'replaced',
    'ready',
    'verified',
  ]);
  const observation = JSON.stringify({
    source: 'runner',
    verified: status === 'succeeded' && (result.verified === true || j.tool === 'ssh_download_file'),
    before: state.safeParse(result.before).data,
    after: state.safeParse(result.after).data,
  });
  const answer = await ctx.seal(j.owner, j.id, 'ssh.answer', result);
  await ctx.commit(
    p,
    {
      action: 'ssh.tool.call',
      target: j.id,
      outcome: status === 'succeeded' ? 'success' : 'error',
      detail: {
        effect: j.effect,
        tool: j.tool,
        runnerId: r.id,
        traceId: j.trace,
        outcomeUnknown: status === 'outcome_unknown',
        code,
        elapsedMs: now - j.sent,
      },
    },
    db
      .prepare(
        "UPDATE ssh_jobs SET status=?,code=?,answer=?,observation=?,finished=? WHERE id=? AND status IN ('dispatched','cancel_requested') AND deadline>? AND " +
          activeGrant,
      )
      .bind(status, code, answer, observation, now, j.id, Date.now(), Date.now()),
    suspend,
  );
  return { ok: true };
}
