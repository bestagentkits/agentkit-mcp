import * as z from 'zod/v4';
import { fromB64url } from '../../apivault/device/device-crypto.js';
import type { Principal } from '../../auth/principal.js';
import { SCOPES } from '../../auth/scopes.js';
import { sha256Hex } from '../../skillx/skill-tree.js';
import {
  activeGrant,
  type Ctx,
  cancelWhere,
  check,
  type Grant,
  id,
  type Job,
  makeId,
  type Runner,
  receipt,
  rights,
  targets,
} from './model.js';

export const controls = {
  pair: z.strictObject({}),
  runners: z.strictObject({ runnerId: id, action: z.enum(['activate', 'revoke']) }),
  grants: rights.extend({
    targetId: id,
    clientId: z.string().regex(/^[!-~]{1,255}$/),
    expiresAt: z.number().int().positive(),
  }),
  revoke: z.strictObject({ grantId: id }),
  decide: z.strictObject({ jobId: id, decision: z.enum(['approve', 'deny']) }),
};
export async function manage(ctx: Ctx, p: Principal, op: string, body: unknown) {
  const { db, issuer } = ctx,
    owner = p.subject,
    now = Date.now();
  check(
    p.clientId === ctx.config.consoleOAuthClientId &&
      !p.scopes.some((x) => x === SCOPES.mcpInvoke || x === SCOPES.sshRun || x.startsWith('ssh:files:')),
    'separation_of_duties',
  );
  check(p.scopes.includes(op === 'decide' ? SCOPES.sshApprove : SCOPES.sshManage), 'insufficient_scope');
  const runners = async () =>
    (
      await db
        .prepare(
          "SELECT * FROM ssh_runners WHERE issuer=? AND owner=? AND status!='revoked' ORDER BY last_seen DESC LIMIT 64",
        )
        .bind(issuer, owner)
        .all<Runner>()
    ).results;
  if (op === 'overview') {
    const grants = (
      await db
        .prepare('SELECT * FROM ssh_grants WHERE issuer=? AND owner=? AND revoked=0 ORDER BY expires DESC LIMIT 256')
        .bind(issuer, owner)
        .all<Grant>()
    ).results;
    const jobs = (
      await db
        .prepare(
          "SELECT * FROM ssh_jobs WHERE issuer=? AND owner=? ORDER BY (status='pending_approval') DESC,created DESC LIMIT 50",
        )
        .bind(issuer, owner)
        .all<Job>()
    ).results;
    return {
      runners: await Promise.all(
        (await runners()).map(async (r) => ({
          runnerId: r.id,
          key: await sha256Hex(fromB64url(r.public_key)),
          targets: targets(r),
          status: r.status,
          lastSeen: r.last_seen,
        })),
      ),
      grants: grants.map((g) => ({
        grantId: g.id,
        clientId: g.client,
        targetId: g.target,
        expiresAt: g.expires,
        ...JSON.parse(g.rights),
      })),
      jobs: await Promise.all(
        jobs.map(async (j) => ({
          ...receipt(j),
          receipt: receipt(j),
          ...(j.status === 'pending_approval' && j.deadline > now && p.scopes.includes(SCOPES.sshApprove)
            ? { plan: await ctx.open(j, 'plan') }
            : {}),
        })),
      ),
    };
  }
  if (op === 'pair') {
    controls.pair.parse(body);
    const code = makeId(),
      expiresAt = now + 600000;
    await ctx.commit(
      p,
      { action: 'ssh.pair.request', outcome: 'success' },
      db
        .prepare(`INSERT INTO ssh_pairings(digest,issuer,owner,expires)
   SELECT ?,?,?,? WHERE (SELECT count(*) FROM ssh_pairings WHERE owner=? AND expires>?)<5`)
        .bind(await sha256Hex(code), issuer, owner, expiresAt, owner, now),
    );
    return { code, expiresAt };
  }
  if (op === 'runners') {
    const { runnerId, action } = controls.runners.parse(body);
    const activate = action === 'activate';
    await ctx.commit(
      p,
      { action: `ssh.runner.${action}`, outcome: 'success', target: runnerId },
      db
        .prepare(`UPDATE ssh_runners SET status=? WHERE issuer=? AND owner=? AND id=? AND status!='revoked'
  AND (?=0 OR (status='pending' AND last_seen>? AND NOT EXISTS(
   SELECT 1 FROM ssh_runners other, json_each(other.targets) a, json_each(ssh_runners.targets) b
   WHERE other.issuer=? AND other.owner=? AND other.status='active' AND json_extract(a.value,'$.targetId')=json_extract(b.value,'$.targetId'))))`)
        .bind(activate ? 'active' : 'revoked', issuer, owner, runnerId, +activate, now - 600000, issuer, owner),
      activate
        ? []
        : [
            db
              .prepare('UPDATE ssh_grants SET revoked=1 WHERE runner=? AND owner=? AND issuer=?')
              .bind(runnerId, owner, issuer),
            db.prepare(cancelWhere('runner=? AND owner=? AND issuer=?')).bind(now, runnerId, owner, issuer),
          ],
    );
  } else if (op === 'grants') {
    const { clientId, targetId, expiresAt, ...acl } = controls.grants.parse(body);
    check(clientId !== p.clientId && expiresAt > now && expiresAt <= now + 366 * 86400000, 'invalid_grant', 400);
    const runner = (await runners()).find(
      (r) => r.status === 'active' && targets(r).some((t) => t.targetId === targetId),
    );
    const target = runner && targets(runner).find((t) => t.targetId === targetId);
    check(runner && target, 'target_not_found', 404);
    for (const access of ['read', 'write', 'replace', 'export'] as const) {
      check((acl[access] ?? []).every((root) => target.roots.some((r) => r.rootId === root && r[access])));
    }
    check(
      acl.export.every((x) => acl.read.includes(x)) &&
        (acl.replace ?? []).every((x) => acl.read.includes(x) && acl.write.includes(x)) &&
        acl.actions.every((x) => target.actions.some((a) => a.actionId === x)),
    );
    const serviceActions = target.actions.filter(
      (a) => acl.actions.includes(a.actionId) && a.actionId.startsWith('service.'),
    );
    const offered = new Set(serviceActions.flatMap((a) => a.services ?? []));
    if (!acl.services && offered.size === 1) acl.services = [...offered];
    check(
      (acl.services ?? []).every((id) => offered.has(id)) &&
        serviceActions.every((a) => !!acl.services?.length && acl.services.every((id) => a.services?.includes(id))),
      'service_denied',
    );
    check(acl.read.length + acl.write.length + acl.actions.length > 0, 'empty_grant', 400);
    const grant = makeId();
    await ctx.commit(
      p,
      { action: 'ssh.grant.create', outcome: 'success', target: grant },
      db
        .prepare(`INSERT INTO ssh_grants(id,issuer,owner,client,runner,target,rights,expires)
 SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM ssh_runners WHERE id=? AND status='active')
 AND (SELECT count(*) FROM ssh_grants WHERE owner=? AND issuer=? AND revoked=0)<256
 ON CONFLICT DO NOTHING`)
        .bind(
          grant,
          issuer,
          owner,
          clientId,
          runner.id,
          targetId,
          JSON.stringify(acl),
          expiresAt,
          runner.id,
          owner,
          issuer,
        ),
    );
  } else if (op === 'revoke') {
    const { grantId } = controls.revoke.parse(body);
    await ctx.commit(
      p,
      { action: 'ssh.grant.revoke', outcome: 'success', target: grantId },
      db
        .prepare('UPDATE ssh_grants SET revoked=1 WHERE id=? AND owner=? AND issuer=? AND revoked=0')
        .bind(grantId, owner, issuer),
      [db.prepare(cancelWhere('grant_id=? AND owner=? AND issuer=?')).bind(now, grantId, owner, issuer)],
    );
  } else {
    const { jobId, decision } = controls.decide.parse(body);
    await ctx.commit(
      p,
      { action: `ssh.approval.${decision}`, outcome: 'success', target: jobId },
      db
        .prepare(
          `UPDATE ssh_jobs SET decision=?,decided=?,status=?,finished=?
 WHERE id=? AND issuer=? AND owner=? AND client<>? AND status='pending_approval' AND deadline>? AND ${activeGrant}`,
        )
        .bind(
          p.clientId,
          now,
          decision === 'approve' ? 'queued' : 'denied',
          decision === 'approve' ? null : now,
          jobId,
          issuer,
          owner,
          p.clientId,
          now,
          now,
        ),
    );
  }
  return { ok: true };
}
