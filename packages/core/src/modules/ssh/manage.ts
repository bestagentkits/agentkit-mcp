import * as z from 'zod/v4';
import { fromB64url } from '../../apivault/device/device-crypto.js';
import { canDecideApprovals, type Principal } from '../../auth/principal.js';
import { SCOPES } from '../../auth/scopes.js';
import { sha256Hex } from '../../skillx/skill-tree.js';
import {
  activeGrant,
  type Ctx,
  cancelWhere,
  check,
  definitionOf,
  type Grant,
  id,
  type Job,
  makeId,
  type Preapproval,
  preapprovable,
  preapprovableAction,
  type Rights,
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
  preapprovals: z
    .strictObject({
      grantId: id,
      actionId: preapprovableAction,
      serviceId: id.optional(),
      approved: z.boolean().describe('true lets this action run without asking; false asks every time again.'),
      definition: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
        .describe('Required when approved is true: the definition shown in the overview that was reviewed.'),
    })
    .refine((x) => (x.actionId === 'service.restart') === (x.serviceId !== undefined))
    .refine((x) => !x.approved || x.definition !== undefined),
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
  const activePreapprovals = async () =>
    (
      await db
        .prepare('SELECT * FROM ssh_preapprovals WHERE issuer=? AND owner=? AND revoked IS NULL')
        .bind(issuer, owner)
        .all<Preapproval>()
    ).results;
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
    const paired = await runners();
    const approved = await activePreapprovals();
    // What each live grant could run without asking, and whether the owner already said so.
    const choices = async (g: Grant) => {
      const runner = paired.find((r) => r.id === g.runner && r.status === 'active');
      const target = runner && targets(runner).find((t) => t.targetId === g.target);
      if (!runner || !target || g.expires <= now) return [];
      const acl: Rights = JSON.parse(g.rights);
      const pairs = acl.actions
        .filter(preapprovable)
        .flatMap((actionId): [string, string][] =>
          actionId === 'service.restart'
            ? (acl.services ?? []).map((service) => [actionId, service])
            : [[actionId, '']],
        );
      return Promise.all(
        pairs.map(async ([actionId, service]) => {
          const definition = await definitionOf(runner.id, target, actionId, service);
          const row = approved.find((a) => a.grant_id === g.id && a.action_id === actionId && a.service === service);
          return {
            actionId,
            ...(service ? { serviceId: service } : {}),
            ...(target.taskDigests?.[actionId] ? { version: target.taskDigests[actionId] } : {}),
            definition,
            approved: row?.definition === definition,
          };
        }),
      );
    };
    return {
      runners: await Promise.all(
        paired.map(async (r) => ({
          runnerId: r.id,
          key: await sha256Hex(fromB64url(r.public_key)),
          targets: targets(r),
          status: r.status,
          lastSeen: r.last_seen,
        })),
      ),
      grants: await Promise.all(
        grants.map(async (g) => ({
          grantId: g.id,
          clientId: g.client,
          targetId: g.target,
          expiresAt: g.expires,
          ...(JSON.parse(g.rights) as Rights),
          preapprovals: await choices(g),
        })),
      ),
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
      check(
        (acl[access] ?? []).every((root) => target.roots.some((r) => r.rootId === root && r[access])),
        'right_not_offered',
      );
    }
    check(
      acl.export.every((x) => acl.read.includes(x)) &&
        (acl.replace ?? []).every((x) => acl.read.includes(x) && acl.write.includes(x)) &&
        acl.actions.every((x) => target.actions.some((a) => a.actionId === x)),
      'right_not_offered',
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
    // One grant per app and server. Granting again replaces it in one transaction with exactly what
    // was chosen now: nothing is carried over, and its open jobs and standing approvals end with it,
    // as on a revoke.
    const earlier = await db
      .prepare('SELECT id FROM ssh_grants WHERE issuer=? AND owner=? AND client=? AND target=? AND revoked=0')
      .bind(issuer, owner, clientId, targetId)
      .first<{ id: string }>();
    const created = { action: 'ssh.grant.create', outcome: 'success', target: grant } as const;
    const insert = db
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
      );
    if (!earlier) await ctx.commit(p, created, insert);
    else {
      const evidence = ctx.audit.evidence?.(p, created);
      check(evidence?.length, 'audit_unavailable', 503);
      await ctx.commit(
        p,
        { action: 'ssh.grant.revoke', outcome: 'success', target: earlier.id, detail: { replacedBy: grant } },
        db.prepare('UPDATE ssh_grants SET revoked=1 WHERE id=? AND revoked=0').bind(earlier.id),
        [
          db.prepare(cancelWhere('grant_id=? AND owner=? AND issuer=?')).bind(now, earlier.id, owner, issuer),
          insert,
          // A refused insert (runner gone) takes the whole change back, so the old access stays.
          db.prepare('INSERT INTO ssh_checks(applied) SELECT 0 WHERE changes()=0'),
          ...evidence,
        ],
      );
    }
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
  } else if (op === 'preapprovals') {
    // Both directions change what runs unattended, so both need the right to decide a request.
    check(p.scopes.includes(SCOPES.sshApprove), 'insufficient_scope');
    const { grantId, actionId, serviceId = '', approved, definition } = controls.preapprovals.parse(body);
    const current = (await activePreapprovals()).find(
      (a) => a.grant_id === grantId && a.action_id === actionId && a.service === serviceId,
    );
    const detail = { actionId, ...(serviceId ? { serviceId } : {}) };
    if (!approved) {
      if (!current) return { ok: true };
      await ctx.commit(
        p,
        { action: 'ssh.preapproval.revoke', outcome: 'success', target: grantId, detail },
        db.prepare('UPDATE ssh_preapprovals SET revoked=? WHERE id=? AND revoked IS NULL').bind(now, current.id),
        // Work that was queued on the strength of it and has not left yet does not leave now.
        [
          db
            .prepare(
              "UPDATE ssh_jobs SET status='cancelled',code='revoked',finished=? WHERE preapproval=? AND status='queued' AND sent IS NULL",
            )
            .bind(now, current.id),
        ],
      );
      return { ok: true };
    }
    // Loosening is for a person signed in directly who may also decide the single request.
    check(canDecideApprovals(p), 'separation_of_duties');
    const grant = await db
      .prepare('SELECT * FROM ssh_grants WHERE id=? AND issuer=? AND owner=? AND revoked=0 AND expires>?')
      .bind(grantId, issuer, owner, now)
      .first<Grant>();
    const runner = grant && (await runners()).find((r) => r.id === grant.runner && r.status === 'active');
    const target = runner && targets(runner).find((t) => t.targetId === grant.target);
    check(grant && runner && target, 'target_not_found', 404);
    const acl: Rights = JSON.parse(grant.rights);
    check(acl.actions.includes(actionId) && (!serviceId || acl.services?.includes(serviceId)), 'right_not_offered');
    check((await definitionOf(runner.id, target, actionId, serviceId)) === definition, 'definition_changed', 409);
    if (current?.definition === definition) return { ok: true };
    const approvalId = makeId();
    const insert = db
      .prepare(
        `INSERT INTO ssh_preapprovals(id,issuer,owner,grant_id,action_id,service,definition,client,created)
 SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM ssh_grants g JOIN ssh_runners r ON r.id=g.runner
 WHERE g.id=? AND g.issuer=? AND g.owner=? AND g.revoked=0 AND g.expires>? AND r.status='active') ON CONFLICT DO NOTHING`,
      )
      .bind(
        approvalId,
        issuer,
        owner,
        grantId,
        actionId,
        serviceId,
        definition,
        p.clientId,
        now,
        grantId,
        issuer,
        owner,
        now,
      );
    // An approval of an earlier definition gives way in the same transaction.
    const [first, more] = current
      ? [
          db.prepare('UPDATE ssh_preapprovals SET revoked=? WHERE id=? AND revoked IS NULL').bind(now, current.id),
          [insert],
        ]
      : [insert, []];
    await ctx.commit(
      p,
      {
        action: 'ssh.preapproval.create',
        outcome: 'success',
        target: grantId,
        detail: { ...detail, definition, preapproval: approvalId },
      },
      first,
      more,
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
