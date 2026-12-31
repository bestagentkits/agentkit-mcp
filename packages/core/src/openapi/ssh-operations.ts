import * as z from 'zod/v4';
import { SCOPES } from '../auth/scopes.js';
import { controls } from '../modules/ssh/manage.js';
import { id, targetSchema } from '../modules/ssh/model.js';
import { runnerSchemas } from '../modules/ssh/runner.js';
import type { Operation } from './document.js';

const name = (value: string) => value[0]?.toUpperCase() + value.slice(1);
const requests = (prefix: string, schemas: Record<string, z.ZodType>) =>
  Object.fromEntries(Object.entries(schemas).map(([op, schema]) => [prefix + name(op), schema]));
export const SSH_REQUEST_SCHEMAS = { ...requests('Ssh', controls), ...requests('SshRunner', runnerSchemas) };
const claim = { jobId: id, digest: z.string() };
const ok = z.strictObject({ ok: z.literal(true) });
export const SSH_RESPONSE_SCHEMAS = {
  SshOk: ok,
  SshPairCode: z.strictObject({ code: id, expiresAt: z.number() }),
  SshOverview: z.strictObject({
    runners: z.array(
      z.strictObject({
        runnerId: id,
        key: z.string(),
        targets: z.array(targetSchema),
        status: z.string(),
        lastSeen: z.number(),
      }),
    ),
    grants: z.array(
      z.looseObject({
        grantId: id,
        targetId: id,
        clientId: z.string(),
        expiresAt: z.number(),
        preapprovals: z.array(
          z.strictObject({
            actionId: z.string(),
            serviceId: id.optional(),
            version: z.string().optional(),
            definition: z.string(),
            approved: z.boolean(),
          }),
        ),
      }),
    ),
    jobs: z.array(z.looseObject({ jobId: id, status: z.string(), traceId: z.string() })),
  }),
  SshFile: z.strictObject({ artifactId: id, sha256: z.string(), size: z.number(), expiresAt: z.number() }),
  SshRunnerIdentity: ok.extend({ runnerId: id }),
  SshOffer: z.union([z.strictObject({}), z.strictObject(claim)]),
  SshDispatch: z.looseObject({
    ...claim,
    targetId: id,
    tool: z.string(),
    hostKey: z.string(),
    args: z.record(z.string(), z.unknown()),
    deadline: z.number(),
  }),
  SshCancel: z.strictObject({ cancel: z.boolean() }),
  SshRefusal: z.strictObject({ code: z.string(), message: z.string(), remediation: z.string() }),
};
const management: Record<keyof typeof controls, string> = {
  pair: 'Issue a single-use runner pairing code',
  runners: 'Activate or revoke a paired runner',
  grants: 'Grant one client selected rights to a registered target',
  revoke: 'Revoke an SSH grant and stop outstanding work',
  decide: 'Approve or deny the exact pending job once',
  preapprovals:
    'Let one named task or service restart of a grant run without asking, or ask again. Both need ssh:approve too',
};
const proof: Record<keyof typeof runnerSchemas, [string, string]> = {
  pair: ['Register a pending runner and its targets', 'SshRunnerIdentity'],
  poll: ['Find the next job without receiving execution authority', 'SshOffer'],
  confirm: ['Atomically dispatch a job once', 'SshDispatch'],
  heartbeat: ['Check whether the runner must cancel the job', 'SshCancel'],
  result: ['Submit a signed job observation', 'SshOk'],
};
const consoleOnly = {
  tag: 'ssh',
  access: 'ssh',
  forbidden: [SCOPES.mcpInvoke, SCOPES.sshRun, SCOPES.sshRead, SCOPES.sshWrite, SCOPES.sshExport],
  scopes: [SCOPES.sshManage],
} as const;
export const SSH_OPERATIONS: Operation[] = [
  {
    ...consoleOnly,
    method: 'get',
    path: '/ssh',
    operationId: 'sshOverview',
    summary: 'Review paired runners, grants, pending jobs and receipts',
    ok: { 200: 'SshOverview' },
  },
  ...Object.entries(management).map(
    ([op, summary]): Operation => ({
      ...consoleOnly,
      method: 'post',
      path: `/ssh/${op}`,
      operationId: `ssh${name(op)}`,
      summary,
      scopes:
        op === 'decide'
          ? [SCOPES.sshApprove]
          : op === 'preapprovals'
            ? [SCOPES.sshManage, SCOPES.sshApprove]
            : [SCOPES.sshManage],
      body: `Ssh${name(op)}`,
      ok: { 200: op === 'pair' ? 'SshPairCode' : 'SshOk' },
    }),
  ),
  ...Object.entries(proof).map(
    ([op, [summary, response]]): Operation => ({
      tag: 'ssh',
      method: 'post',
      path: `/ssh/runner/${op}`,
      operationId: `sshRunner${name(op)}`,
      access: 'ssh-proof',
      summary,
      body: `SshRunner${name(op)}`,
      ok: { 200: response },
    }),
  ),
  {
    tag: 'ssh',
    method: 'post',
    path: '/ssh/files',
    operationId: 'sshStageFile',
    access: 'ssh',
    summary: 'Stage up to 1 MiB for an approved create-only upload',
    body: 'binary',
    scopes: [SCOPES.sshWrite],
    ok: { 200: 'SshFile' },
  },
  {
    tag: 'ssh',
    method: 'get',
    path: '/ssh/files/{artifactId}',
    operationId: 'sshExportFile',
    access: 'ssh',
    summary: 'Retrieve an approved unexpired file with the original grant',
    scopes: [SCOPES.sshRead, SCOPES.sshExport],
    ok: { 200: 'binary' },
  },
];
