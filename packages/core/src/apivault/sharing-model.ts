import * as z from 'zod/v4';
import { validateArguments } from '../modules/gateway/schema-validate.js';
import { OPERATION_NAME } from './model.js';
import { constraintProblem, constraintSchema } from './sharing-constraints.js';

/**
 * Workspace sharing of REST collections (ADR 0039): the names, rights and limits a workspace and a
 * share carry. Everything here is validated input; messages name fields, never submitted values.
 */

/**
 * The rights a member can hold, kept apart: `viewer` discovers the shared operations only, `caller`
 * invokes them, `editor` edits their definitions, `approver` decides the members' held calls and
 * approves changed definitions, and `admin` manages members, shares and limits. Any role implies
 * discovery. No role implies another.
 */
export const WORKSPACE_ROLES = ['viewer', 'caller', 'editor', 'approver', 'admin'] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

/** Workspace slugs: unique on the instance, part of every shared server name. */
export const WORKSPACE_SLUG = /^[a-z0-9][a-z0-9-]{0,11}$/;
/** Share names: unique in their workspace, the rest of the shared server name. */
export const SHARE_NAME = /^[a-z0-9][a-z0-9-]{0,16}$/;
/**
 * A shared server's name: `S_<workspace slug>_<share name>`, at most 32 characters like a
 * connection name. It starts with an upper-case letter, which no connection name can, so it never
 * shadows a member's own connection, and it holds no `__`, so a direct tool alias stays unambiguous.
 */
const SHARED_SERVER = /^S_([a-z0-9][a-z0-9-]{0,11})_([a-z0-9][a-z0-9-]{0,16})$/;

export function sharedServerName(slug: string, share: string): string {
  return `S_${slug}_${share}`;
}

/** The workspace slug and share name a shared server name holds, or null for any other name. */
export function parseSharedServerName(name: string): { slug: string; share: string } | null {
  const match = SHARED_SERVER.exec(name);
  return match ? { slug: match[1] as string, share: match[2] as string } : null;
}

/** The owner namespace of a member's held calls in a workspace (the `approvals.owner` column). */
export function workspaceApprovalOwner(workspaceId: string, subject: string): string {
  return `${WORKSPACE_APPROVAL_PREFIX}${workspaceId}:${subject}`;
}

/**
 * Prefix of every workspace approval namespace. Like the `service-owner:` rate limit key it cannot
 * be a person's own subject in practice, and every query that reads these rows names the workspace.
 */
export const WORKSPACE_APPROVAL_PREFIX = 'api-workspace:';

export function workspacePrefix(workspaceId: string): string {
  return `${WORKSPACE_APPROVAL_PREFIX}${workspaceId}:`;
}

/**
 * The half-open range `[from, to)` of every string that starts with `prefix`, as SQL can search it
 * with an index (`owner >= ? AND owner < ?`), where `substr(owner, 1, n) = ?` reads every row.
 */
export function prefixRange(prefix: string): [string, string] {
  const last = prefix.charCodeAt(prefix.length - 1);
  return [prefix, `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`];
}

/** SQL true when `approvals.owner` starts with the prefix bound as {@link prefixRange}'s pair. */
export const OWNER_IN_RANGE = 'owner >= ? AND owner < ?';

/** Stored role sets read as `,caller,approver,`, so one role is a plain `instr` test in SQL. */
export function storedRoles(roles: readonly WorkspaceRole[]): string {
  const unique = WORKSPACE_ROLES.filter((role) => roles.includes(role));
  return `,${unique.join(',')},`;
}

export function parseRoles(stored: string | null | undefined): WorkspaceRole[] {
  if (!stored) return [];
  return WORKSPACE_ROLES.filter((role) => stored.includes(`,${role},`));
}

/** SQL that is true when the member row `m` holds `role` (bound as the `,role,` needle). */
export const ROLE_SQL = (alias: string) => `instr(${alias}.roles, ?) > 0`;
export const roleNeedle = (role: WorkspaceRole) => `,${role},`;

export const SHARING_LIMITS = {
  maxWorkspacesPerOwner: 10,
  maxMembersPerWorkspace: 200,
  maxSharesPerWorkspace: 50,
  /** Shares a member's discovery and listing read in one request. */
  maxSharesPerMember: 50,
  maxOperationsPerShare: 1000,
  maxPinnedPerShare: 20,
  maxAgentsPerShare: 20,
  maxDelegationsPerShare: 50,
  /** Longest delegation of an owner's credential. */
  maxDelegationMs: 30 * 24 * 60 * 60_000,
  minApprovalTtlMs: 60_000,
  maxApprovalTtlMs: 24 * 60 * 60_000,
  /** One share's limits document, serialized. */
  maxLimitsBytes: 32 * 1024,
} as const;

const Subject = z.string().min(1).max(256);
const Role = z.enum(WORKSPACE_ROLES);
export const RolesInput = z.array(Role).min(1).max(WORKSPACE_ROLES.length);

export const WorkspaceInput = z
  .object({
    slug: z.string().regex(WORKSPACE_SLUG),
    name: z.string().min(1).max(100),
    maxApprovalTtlSeconds: z
      .number()
      .int()
      .min(SHARING_LIMITS.minApprovalTtlMs / 1000)
      .max(SHARING_LIMITS.maxApprovalTtlMs / 1000)
      .nullable()
      .optional(),
  })
  .strict();
export const WorkspacePatch = WorkspaceInput.omit({ slug: true }).partial().strict();

export const MemberInput = z.object({ subject: Subject, roles: RolesInput }).strict();
export const MemberPatch = z.object({ roles: RolesInput }).strict();

const Per = z.enum(['workspace', 'member', 'agent']);
export type LimitScope = z.infer<typeof Per>;
const Window = z
  .number()
  .int()
  .min(60)
  .max(31 * 24 * 60 * 60);
const Scalar = z.union([z.string().max(256), z.number(), z.boolean()]);

/** A constraint on one argument of one operation, checked before anything is sent. */
export const ParameterConstraint = z
  .object({
    enum: z.array(Scalar).min(1).max(100).optional(),
    pattern: z.string().min(1).max(256).optional(),
    minLength: z.number().int().min(0).max(100_000).optional(),
    maxLength: z.number().int().min(0).max(100_000).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    maxItems: z.number().int().min(0).max(1000).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'a parameter constraint needs at least one keyword');
export type ParameterConstraint = z.infer<typeof ParameterConstraint>;

const OperationName = z.string().regex(OPERATION_NAME);
const ArgumentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/);

/**
 * A share's limits. Counted limits (`rate`, `count`, `cost`) are kept per workspace (all members
 * together), per member, or per member and agent (OAuth client); every one is consumed atomically
 * right before a call is sent and given back when the call is then refused, so a refused call is
 * never charged and parallel calls never pass a limit. `agents` lets only those OAuth clients call;
 * `parameters` constrains argument values per operation; `data` caps the bytes read and the pages
 * followed.
 */
export const ShareLimits = z
  .object({
    agents: z.array(z.string().min(1).max(128)).min(1).max(SHARING_LIMITS.maxAgentsPerShare).optional(),
    rate: z
      .object({ perMinute: z.number().int().min(1).max(10_000), per: Per.default('member') })
      .strict()
      .optional(),
    count: z
      .array(
        z
          .object({ max: z.number().int().min(1).max(1_000_000), windowSeconds: Window, per: Per.default('member') })
          .strict(),
      )
      .min(1)
      .max(4)
      .optional(),
    cost: z
      .object({
        budget: z.number().int().min(1).max(1_000_000_000),
        windowSeconds: Window,
        per: Per.default('workspace'),
        defaultWeight: z.number().int().min(0).max(1_000_000).default(1),
        weights: z.record(OperationName, z.number().int().min(0).max(1_000_000)).optional(),
      })
      .strict()
      .optional(),
    parameters: z.record(OperationName, z.record(ArgumentName, ParameterConstraint)).optional(),
    data: z
      .object({
        maxResponseBytes: z
          .number()
          .int()
          .min(1024)
          .max(32 * 1024 * 1024)
          .optional(),
        maxPages: z.number().int().min(1).max(4).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ShareLimits = z.infer<typeof ShareLimits>;

export class SharingInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The checks of a limits document beyond its shape. Each pattern compiles, and the constraint
 * schemas are ones the gateway's bounded validator accepts (a pattern it would refuse as too
 * expensive is refused now, not on every call). With `operations` (the input schema of every
 * operation the share covers, by name), each constraint must also be able to apply: its operation
 * is shared, it names an argument of that operation (or `body.<field>`), and its keywords fit the
 * argument's type; a constraint that could never apply is refused instead of saved as a limit that
 * looks set and narrows nothing. Returns the document as stored.
 */
export function checkLimits(
  limits: ShareLimits,
  operations?: ReadonlyMap<string, Record<string, unknown>>,
): ShareLimits {
  if (new TextEncoder().encode(JSON.stringify(limits)).length > SHARING_LIMITS.maxLimitsBytes) {
    throw new SharingInputError('invalid_limits', `limits must be at most ${SHARING_LIMITS.maxLimitsBytes} bytes`);
  }
  for (const [operation, parameters] of Object.entries(limits.parameters ?? {})) {
    const inputSchema = operations?.get(operation);
    if (operations && !inputSchema) {
      throw new SharingInputError(
        'invalid_limits',
        `limits.parameters names "${operation}", which this share does not cover; constrain a shared operation`,
      );
    }
    for (const [name, constraint] of Object.entries(parameters)) {
      const field = `limits.parameters.${operation}.${name}`;
      if (constraint.pattern !== undefined) {
        try {
          new RegExp(constraint.pattern, 'u');
        } catch {
          throw new SharingInputError('invalid_limits', `${field}.pattern is not a valid regular expression`);
        }
      }
      if (inputSchema) {
        const problem = constraintProblem(inputSchema, name, constraint);
        if (problem) throw new SharingInputError('invalid_limits', `${field} can never apply: ${problem}`);
      }
      const probe = validateArguments(constraintSchema({ [name]: constraint }, inputSchema ?? {}), {});
      if (!probe.ok && probe.code === 'schema_unsupported') {
        throw new SharingInputError('invalid_limits', `${field} cannot be checked safely (${probe.reason})`);
      }
    }
  }
  return limits;
}

export interface Workspace {
  id: string;
  owner: string;
  slug: string;
  name: string;
  maxApprovalTtlMs: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceMember {
  workspaceId: string;
  subject: string;
  roles: WorkspaceRole[];
  addedBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceShare {
  id: string;
  workspaceId: string;
  owner: string;
  connectionId: string;
  name: string;
  /** The operations shared; null shares every operation of the collection. */
  operations: string[] | null;
  /** Operations listed as direct (pinned) tools for the members who may call them. */
  pinned: string[];
  limits: ShareLimits;
  createdAt: number;
  updatedAt: number;
}

/** The stored limits document, read back; an unreadable one reads as the tightest (no agent may call). */
export function parseStoredLimits(raw: string | null): ShareLimits {
  try {
    const parsed = ShareLimits.safeParse(JSON.parse(raw ?? '{}'));
    if (parsed.success) return parsed.data;
  } catch {
    // Fall through to the closed default.
  }
  return { agents: ['\u0000'] };
}

export function parseNameList(raw: string | null): string[] | null {
  if (raw === null) return null;
  return raw.split(',').filter((name) => name.length > 0);
}

export function storedNameList(names: readonly string[] | null | undefined): string | null {
  if (names === null || names === undefined) return null;
  return `,${[...new Set(names)].sort().join(',')},`;
}
