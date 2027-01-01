import * as z from 'zod/v4';
import { randomId } from '../../apivault/device/device-crypto.js';
import type { AuditEvent } from '../../audit/audit.js';
import type { Principal } from '../../auth/principal.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import { sha256Hex } from '../../skillx/skill-tree.js';
import { batchChanges, type SqlStatement } from '../../store/sql.js';
import { createCredentialVault, parseKeyring } from '../../upstream/credential-vault.js';
import type { ModuleServices } from '../module.js';
import type { SshErrorCode } from './errors.js';

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const taskId = z.string().regex(/^task\.[a-zA-Z0-9_-]{1,48}$/);
export const action = z.union([z.enum(['system.summary', 'disk.usage', 'service.status', 'service.restart']), taskId]);
export const targetSchema = z
  .strictObject({
    targetId: id,
    alias: label,
    os: label,
    environment: label,
    hostKey: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
    roots: z
      .array(
        z.strictObject({
          rootId: id,
          read: z.boolean(),
          write: z.boolean(),
          export: z.boolean(),
          backend: z.literal('managed').optional(),
          replace: z.boolean().optional(),
        }),
      )
      .max(32),
    taskDigests: z.record(taskId, z.string().regex(/^[0-9a-f]{64}$/)).optional(),
    actions: z.array(z.strictObject({ actionId: action, services: z.array(id).max(64).optional() })).max(32),
  })
  .refine(
    (t) =>
      new Set(t.roots.map((r) => r.rootId)).size === t.roots.length &&
      t.roots.every(
        (r) =>
          (r.read || r.write) &&
          (!r.export || r.read) &&
          (t.os.toLowerCase() === 'linux' || (t.os.toLowerCase() === 'windows' && r.backend === 'managed')) &&
          (!r.replace || (r.backend === 'managed' && r.write && r.read)),
      ) &&
      t.actions.every(
        (a) => !a.actionId.startsWith('task.') || (!a.services?.length && !!t.taskDigests?.[a.actionId]),
      ) &&
      Object.keys(t.taskDigests ?? {}).length === t.actions.filter((a) => a.actionId.startsWith('task.')).length &&
      new Set(t.actions.map((a) => a.actionId)).size === t.actions.length,
  );
export const rights = z.strictObject({
  actions: z.array(action).max(32),
  services: z.array(id).max(128).optional(),
  read: z.array(id).max(32),
  write: z.array(id).max(32),
  replace: z.array(id).max(32).optional(),
  export: z.array(id).max(32),
});
export type Target = z.infer<typeof targetSchema>;
export type Rights = z.infer<typeof rights>;
export interface Runner {
  id: string;
  public_key: string;
  owner: string;
  targets: string;
  last_seen: number;
  status: string;
}
export interface Grant {
  id: string;
  client: string;
  owner: string;
  runner: string;
  target: string;
  rights: string;
  expires: number;
  targets: string;
  last_seen: number;
}
export interface Job {
  id: string;
  owner: string;
  client: string;
  oauth: string;
  grant_id: string;
  runner: string;
  target: string;
  tool: string;
  action_id: string | null;
  effect: string;
  request_hash: string;
  digest: string;
  observation: string | null;
  plan: string | null;
  status: string;
  created: number;
  deadline: number;
  trace: string;
  decision: string | null;
  decided: number | null;
  sent: number | null;
  finished: number | null;
  answer: string | null;
  code: string | null;
  /** The owner's standing approval this job was queued under, if any. */
  preapproval: string | null;
}
export interface Preapproval {
  id: string;
  grant_id: string;
  action_id: string;
  service: string;
  definition: string;
  client: string;
}
/** Only an action the runner fully fixes can run without asking. Files never can. */
export const preapprovableAction = z.union([z.literal('service.restart'), taskId]);
export const preapprovable = (actionId: string) => preapprovableAction.safeParse(actionId).success;
/**
 * What a standing approval was given to. It covers the runner, the server, its pinned host key, the
 * action, the service and, for a task, the digest of its programs; any difference asks again.
 */
export function definitionOf(runner: string, t: Target, actionId: string, service: string) {
  const version = t.taskDigests?.[actionId] ?? '';
  return sha256Hex(
    canonicalJson(['ak-ssh-definition-v1', 1, runner, t.targetId, t.os, t.hostKey, actionId, service, version]),
  );
}
export const targets = (r: { targets: string }): Target[] => JSON.parse(r.targets);
export const actor = (owner: string, clientId: string): Principal => ({
  subject: owner,
  clientId,
  kind: 'user',
  scopes: [],
  expiresAt: 0,
});
export class SshError extends Error {
  constructor(
    readonly code: SshErrorCode,
    readonly status: 400 | 403 | 404 | 409 | 413 | 503 = 400,
  ) {
    super(code);
  }
}
export function check(v: unknown, code: SshErrorCode = 'policy_denied', status: SshError['status'] = 403): asserts v {
  if (!v) throw new SshError(code, status);
}
export const activeGrant = `EXISTS (SELECT 1 FROM ssh_grants g JOIN ssh_runners r ON g.runner=r.id
 WHERE g.id=ssh_jobs.grant_id AND g.issuer=ssh_jobs.issuer AND g.owner=ssh_jobs.owner AND g.client=ssh_jobs.client
 AND g.runner=ssh_jobs.runner AND g.revoked=0 AND g.expires>? AND r.status='active')
 AND NOT EXISTS (SELECT 1 FROM owner_stops WHERE owner=ssh_jobs.owner)`;
export const running = "('pending_approval','queued','dispatched','cancel_requested')";
export function cancelWhere(filter: string) {
  return (
    `UPDATE ssh_jobs SET status=CASE WHEN sent IS NULL THEN 'cancelled' ELSE 'outcome_unknown' END,
 code='revoked',finished=? WHERE status IN ` +
    running +
    ' AND ' +
    filter
  );
}
export function context(services: ModuleServices) {
  const { config, audit } = services;
  check(services.db, 'ssh_unavailable', 503);
  const db = services.db;
  check(db && audit.evidence && config.dataEncryptionKeys, 'ssh_unavailable', 503);
  const issuer = config.issuer;
  const vault = async () =>
    createCredentialVault(await parseKeyring(config.dataEncryptionKeys, config.dataEncryptionKeyId));
  async function seal(owner: string, connectionId: string, purpose: string, data: unknown) {
    return JSON.stringify(await (await vault()).sealData(data, { owner, connectionId }, purpose));
  }
  async function open<T>(j: Job, field: 'plan' | 'answer'): Promise<T> {
    const data = j[field];
    check(data, 'result_expired', 409);
    return (await (
      await vault()
    ).openData(JSON.parse(data), { owner: j.owner, connectionId: j.id }, `ssh.${field}`)) as T;
  }
  async function commit(p: Principal, event: AuditEvent, statement: SqlStatement, more: SqlStatement[] = []) {
    const evidence = audit.evidence?.(p, event);
    check(evidence?.length, 'audit_unavailable', 503);
    // A lost compare-and-set must roll back the entire transaction, including the audit.
    const assertChanged = db.prepare('INSERT INTO ssh_checks(applied) SELECT 0 WHERE changes()=0');
    const [result] = await db.batch([statement, assertChanged, ...more, ...evidence]).catch((err: unknown) => {
      if (String(err).includes('ssh_affected')) throw new SshError('state_changed', 409);
      throw new SshError('audit_unavailable', 503);
    });
    check(batchChanges(result) > 0, 'state_changed', 409);
  }
  async function grants(p: Principal) {
    const { results } = await db
      .prepare(`SELECT g.*,r.targets,r.last_seen FROM ssh_grants g JOIN ssh_runners r ON g.runner=r.id
    WHERE g.issuer=? AND g.owner=? AND g.client=? AND g.revoked=0 AND g.expires>? AND r.status='active'
    AND NOT EXISTS(SELECT 1 FROM owner_stops WHERE owner=g.owner) ORDER BY g.target LIMIT 256`)
      .bind(issuer, p.subject, p.clientId, Date.now())
      .all<Grant>();
    return results;
  }
  return {
    db,
    config,
    issuer,
    audit,
    storage: config.artifactsEnabled ? services.artifactStorage : undefined,
    seal,
    open,
    commit,
    grants,
  };
}
export type Ctx = ReturnType<typeof context>;
export function asError(e: unknown) {
  if (e instanceof SshError) return e;
  if (e instanceof z.ZodError || e instanceof SyntaxError) return new SshError('invalid_request');
  return new SshError('ssh_unavailable', 503);
}
export const makeId = () => randomId('ssh_');
export function receipt(j: Job) {
  return {
    jobId: j.id,
    traceId: j.trace,
    actionVersion: 1,
    targetId: j.target,
    runnerId: j.runner,
    grantId: j.grant_id,
    clientId: j.client,
    tool: j.tool,
    ...(j.action_id ? { actionId: j.action_id } : {}),
    decision: j.decision ? (j.preapproval ? 'preapproved' : j.status === 'denied' ? 'denied' : 'approved') : null,
    effect: j.effect,
    status: j.status,
    createdAt: j.created,
    decidedBy: j.decision,
    decidedAt: j.decided,
    ...(j.preapproval ? { preApprovalId: j.preapproval } : {}),
    dispatchedAt: j.sent,
    finishedAt: j.finished,
    code: j.code,
    digest: j.digest,
    deadline: j.deadline,
    certainty:
      j.status === 'outcome_unknown' ? 'unknown' : j.sent ? (j.finished ? 'reported' : 'in_flight') : 'not_dispatched',
    ...(j.observation ? { verification: JSON.parse(j.observation) } : {}),
  };
}
export const fileLimit = 1024 * 1024;
export async function limited(req: Request, max: number) {
  const reader = req.body?.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  if (reader)
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new SshError('too_large', 413);
      }
      parts.push(value);
    }
  const data = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    data.set(part, at);
    at += part.byteLength;
  }
  return data;
}
