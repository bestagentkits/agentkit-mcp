import * as z from 'zod/v4';
import { OPERATION_NAME } from '../../apivault/model.js';
import { WORKSPACE_APPROVAL_STATUSES } from '../../apivault/sharing-approvals.js';
import {
  SHARE_NAME,
  SHARING_LIMITS,
  ShareLimits,
  sharedServerName,
  WORKSPACE_ROLES,
  type Workspace,
  type WorkspaceMember,
  type WorkspaceRole,
  type WorkspaceShare,
} from '../../apivault/sharing-model.js';
import type { Delegation } from '../../apivault/sharing-store.js';
import { ShownBaseUrl } from './api-vault-schemas.js';

/**
 * Request and response shapes of workspace sharing (ADR 0039), shared by the management routes and
 * the OpenAPI document. A share carries definitions only: no response here ever holds a credential
 * value, and a member's own credential is reported by environment id alone.
 */

const timestamp = () => z.number().int().describe('Unix time in milliseconds');
const OperationNames = z.array(z.string().regex(OPERATION_NAME)).max(SHARING_LIMITS.maxOperationsPerShare);

export const ShareInput = z
  .object({
    connectionId: z.string().min(1).max(64).describe('One of your own REST collections'),
    name: z.string().regex(SHARE_NAME).describe('Unique in the workspace; members call `S_<workspace slug>_<name>`'),
    operations: OperationNames.nullable()
      .optional()
      .describe('The operations shared; null or absent shares every operation of the collection'),
    pinned: z
      .array(z.string().regex(OPERATION_NAME))
      .max(SHARING_LIMITS.maxPinnedPerShare)
      .optional()
      .describe(
        'Kept for compatibility: an API operation is never listed as a tool; members find and call it through the gateway tools',
      ),
    limits: ShareLimits.optional(),
  })
  .strict();

export const SharePatch = ShareInput.omit({ connectionId: true, name: true })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'nothing to update');

export const DelegationInput = z
  .object({
    environmentId: z.string().min(1).max(64),
    member: z
      .string()
      .min(1)
      .max(256)
      .nullable()
      .optional()
      .describe('The member it is for; null or absent delegates to every member who may call'),
    operations: OperationNames.min(1).nullable().optional().describe('The operations it covers; null for all shared'),
    expiresInSeconds: z
      .number()
      .int()
      .min(60)
      .max(SHARING_LIMITS.maxDelegationMs / 1000),
  })
  .strict();

/** A member's own credential for one environment of a share; validated like an environment credential. */
export const MemberCredentialBody = z.object({ credential: z.unknown(), baseUrl: ShownBaseUrl }).strict();

export const OperationApproveBody = z.object({ fingerprint: z.string().min(1).max(80) }).strict();

export const WorkspaceApprovalQuery = z.object({ status: z.enum(WORKSPACE_APPROVAL_STATUSES).optional() });

// --- Views ----------------------------------------------------------------------------------

const Roles = z.array(z.enum(WORKSPACE_ROLES));

export const WorkspaceView = z
  .object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    owner: z.string(),
    maxApprovalTtlSeconds: z.number().int().nullable(),
    roles: Roles.describe("The caller's own roles in the workspace"),
    createdAt: timestamp(),
    updatedAt: timestamp(),
  })
  .describe('A workspace and the caller’s roles in it');

export const MemberView = z.object({
  subject: z.string(),
  roles: Roles,
  addedBy: z.string(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});

export const ShareView = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    server: z.string().describe('The server name members discover and call: `S_<workspace slug>_<share name>`'),
    owner: z.string(),
    connectionId: z.string(),
    name: z.string(),
    operations: z.array(z.string()).nullable(),
    pinned: z.array(z.string()),
    limits: z.record(z.string(), z.unknown()),
    createdAt: timestamp(),
    updatedAt: timestamp(),
  })
  .describe('A REST collection shared into a workspace: definitions and limits, never a credential');

export const DelegationView = z
  .object({
    id: z.string(),
    shareId: z.string(),
    environmentId: z.string(),
    member: z.string().nullable(),
    operations: z.array(z.string()).nullable(),
    expiresAt: timestamp(),
    createdAt: timestamp(),
    revokedAt: timestamp().nullable(),
    active: z.boolean(),
  })
  .describe("An explicit, expiring delegation of the share owner's credential");

export const WorkspaceApprovalView = z.object({
  id: z.string(),
  status: z.string(),
  requester: z.string().nullable().describe('The member whose call waits'),
  requesterClientId: z.string(),
  connectionId: z.string(),
  toolName: z.string(),
  fingerprint: z.string(),
  argsDigest: z.string(),
  decidedBy: z.string().nullable(),
  decidedByClientId: z.string().nullable(),
  createdAt: timestamp(),
  expiresAt: timestamp(),
  decidedAt: timestamp().nullable(),
  consumedAt: timestamp().nullable(),
});

export const MemberCredentialsView = z.object({
  environments: z.array(z.string()).describe('Environment ids you set your own credential for; never values'),
  destinations: z
    .array(z.object({ id: z.string(), name: z.string(), baseUrl: z.string() }))
    .describe(
      'Every environment of the collection and where it sends a credential; send the `baseUrl` you checked along with yours',
    ),
});

export function workspaceView(workspace: Workspace, roles: readonly WorkspaceRole[]) {
  return {
    id: workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    owner: workspace.owner,
    maxApprovalTtlSeconds: workspace.maxApprovalTtlMs === null ? null : workspace.maxApprovalTtlMs / 1000,
    roles: [...roles],
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  };
}

export function memberView(member: WorkspaceMember) {
  return {
    subject: member.subject,
    roles: member.roles,
    addedBy: member.addedBy,
    createdAt: member.createdAt,
    updatedAt: member.updatedAt,
  };
}

export function shareView(workspace: Workspace, share: WorkspaceShare) {
  return {
    id: share.id,
    workspaceId: share.workspaceId,
    server: sharedServerName(workspace.slug, share.name),
    owner: share.owner,
    connectionId: share.connectionId,
    name: share.name,
    operations: share.operations,
    pinned: share.pinned,
    limits: share.limits as Record<string, unknown>,
    createdAt: share.createdAt,
    updatedAt: share.updatedAt,
  };
}

export function delegationView(delegation: Delegation, at: number) {
  return {
    id: delegation.id,
    shareId: delegation.shareId,
    environmentId: delegation.environmentId,
    member: delegation.member,
    operations: delegation.operations,
    expiresAt: delegation.expiresAt,
    createdAt: delegation.createdAt,
    revokedAt: delegation.revokedAt,
    active: delegation.revokedAt === null && delegation.expiresAt > at,
  };
}

// --- Envelopes (OpenAPI) ----------------------------------------------------------------------

export const WorkspaceList = z.object({ items: z.array(WorkspaceView) });
export const WorkspaceEnvelope = z.object({ workspace: WorkspaceView });
export const WorkspaceMemberList = z.object({ items: z.array(MemberView), total: z.number().int() });
export const WorkspaceMemberEnvelope = z.object({ member: MemberView });
export const ShareList = z.object({ items: z.array(ShareView), total: z.number().int() });
export const ShareEnvelope = z.object({ share: ShareView });
export const DelegationList = z.object({ items: z.array(DelegationView) });
export const DelegationEnvelope = z.object({ delegation: DelegationView });
export const WorkspaceApprovalList = z.object({
  items: z.array(WorkspaceApprovalView),
  nextOffset: z.number().int().nullable(),
});
export const WorkspaceApprovalEnvelope = z.object({ approval: WorkspaceApprovalView });
export const WorkspaceApprovalDetailEnvelope = z.object({
  approval: WorkspaceApprovalView.safeExtend({
    arguments: z
      .record(z.string(), z.unknown())
      .nullable()
      .describe(
        'The held call’s arguments while it waits, for a person signed in directly; credential-like values redacted',
      ),
    argumentsRedacted: z.boolean(),
  }),
});
