import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { durableCommit } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import {
  checkDefinition,
  definitionDigest,
  type FunctionDefinition,
  type FunctionDefinitionInput,
  nameRefusal,
  type VersionOrigin,
} from '../../functions/model.js';
import { type Compatibility, compatibility } from '../../functions/schema-compat.js';
import { signatureOf } from '../../functions/signature.js';
import { diffSources, type SourceDiff } from '../../functions/source-diff.js';
import { createFunctionStore, type StoredFunction, type StoredVersion } from '../../functions/store.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import type { GatewayContext } from './context.js';
import { worksAutomatically } from './permission-service.js';

/**
 * The changes of reusable functions (ADR 0043), shared by the management routes
 * (`rest-functions.ts`, also reached in process by the `api_functions` MCP tool) and the agents'
 * `mcp_propose_function`. Every write commits with its audit record; refusals a cap, a race or a
 * compatibility check decided are audited with the reason only, never a submitted value.
 */

export interface Refusal {
  ok: false;
  status: ContentfulStatusCode;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

const refusal = (
  status: ContentfulStatusCode,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Refusal => ({ ok: false, status, code, message, ...(details ? { details } : {}) });

/** A function as its owner reads it. */
export function functionView(fn: StoredFunction, current: StoredVersion | null) {
  return {
    id: fn.id,
    name: fn.name,
    latestVersion: fn.latestVersion,
    current: current
      ? {
          version: current.version,
          major: current.major,
          description: current.description,
          inputSchema: current.inputSchema,
          outputSchema: current.outputSchema,
          signature: signatureOf(fn.name, current.inputSchema, current.outputSchema),
        }
      : null,
    createdAt: fn.createdAt,
    updatedAt: fn.updatedAt,
  };
}

/** Who made a callable version callable. A person never approves a version with the client that wrote it. */
export function approvalOf(version: StoredVersion): 'automatic' | 'person' | null {
  if (version.status !== 'approved') return null;
  return version.decidedClient === version.authorClient ? 'automatic' : 'person';
}

/**
 * Whether a function version this principal saves is callable at once, and whether it may withdraw one
 * (ADR 0055): its work runs without review, the deployment lets agents run their own code (Code Mode),
 * and it is not an organization's client. That one reaches fewer servers than the account, so its code
 * would reach more in the hands of another client.
 */
export async function functionsNeedNoReview(ctx: GatewayContext, principal: Principal): Promise<boolean> {
  return (
    ctx.config.gatewayCodeModeEnabled && principal.kind !== 'enterprise' && (await worksAutomatically(ctx, principal))
  );
}

/** One version as its owner reads it; `source` only when asked for one version. */
export function versionView(name: string, version: StoredVersion, withSource = false) {
  return {
    functionId: version.functionId,
    version: version.version,
    major: version.major,
    status: version.status,
    origin: version.origin,
    language: version.language,
    description: version.description,
    digest: version.digest,
    inputSchema: version.inputSchema,
    outputSchema: version.outputSchema,
    signature: signatureOf(name, version.inputSchema, version.outputSchema),
    tools: version.tools,
    timeoutMs: version.timeoutMs,
    maxToolCalls: version.maxToolCalls,
    sourceBytes: new TextEncoder().encode(version.source).byteLength,
    restoredFrom: version.restoredFrom,
    authorClientId: version.authorClient,
    createdAt: version.createdAt,
    decidedAt: version.decidedAt,
    decidedByClientId: version.decidedClient,
    approval: approvalOf(version),
    ...(withSource ? { source: version.source } : {}),
  };
}

const DEFINITION_FIELDS = [
  'description',
  'language',
  'source',
  'inputSchema',
  'outputSchema',
  'tools',
  'timeoutMs',
  'maxToolCalls',
] as const;

/** The definition fields that differ between two versions. */
export function changedFields(before: FunctionDefinition | null, after: FunctionDefinition): string[] {
  if (!before) return [...DEFINITION_FIELDS];
  return DEFINITION_FIELDS.filter((field) => canonicalJson(before[field]) !== canonicalJson(after[field]));
}

export interface VersionDiff {
  from: number;
  to: number;
  changes: string[];
  source: SourceDiff;
  compatibility: Compatibility;
}

export function diffVersions(before: StoredVersion, after: StoredVersion): VersionDiff {
  return {
    from: before.version,
    to: after.version,
    changes: changedFields(before, after),
    source: diffSources(before.source, after.source),
    compatibility: compatibility(before, after),
  };
}

/** Audit detail of a refusal: the reason and a dry-run marker, never a value. */
async function auditRefusal(
  ctx: GatewayContext,
  principal: Principal,
  action: string,
  reason: string,
  dryRun: boolean,
  target?: string,
): Promise<void> {
  await ctx.audit.record(principal, {
    action,
    outcome: 'denied',
    ...(target === undefined ? {} : { target }),
    detail: { reason, ...(dryRun ? { dryRun: true } : {}) },
  });
}

export interface SaveRequest {
  /** The function a new version goes to, or null to create one named `name`. */
  fn: StoredFunction | null;
  name?: string;
  body: Omit<FunctionDefinitionInput, 'breaking' | 'expectedLatest'> & { breaking?: boolean; expectedLatest?: number };
  origin: VersionOrigin;
  /** The audit action: `gateway.function.add|save|propose|restore`. */
  action: string;
  restoredFrom?: number;
  dryRun: boolean;
}

export type SaveResult =
  | {
      ok: true;
      dryRun: false;
      fn: StoredFunction;
      version: StoredVersion;
      compatibility: Compatibility | null;
    }
  | {
      ok: true;
      dryRun: true;
      action: string;
      diff: { changes: string[]; against: number | null };
      effects: string[];
      preview: Record<string, unknown>;
    }
  | Refusal;

/**
 * Save a new version (and the function, for its first one). Where {@link functionsNeedNoReview}
 * it is callable at once; otherwise it starts `proposed`, whoever saves it. It is compared with the latest approved
 * version, and a change that is not compatible is refused (`breaking_change`, 409, with the breaks) unless the request starts a new major with
 * `breaking: true`. With `dryRun`, every check runs and nothing is written or audited as a change.
 */
export async function saveVersion(
  ctx: GatewayContext,
  principal: Principal,
  request: SaveRequest,
): Promise<SaveResult> {
  const { body, dryRun, action } = request;
  const owner = principal.subject;
  const store = createFunctionStore(ctx.db, ctx.now);
  const target = request.fn?.id;
  const deny = async (result: Refusal) => {
    await auditRefusal(ctx, principal, action, result.code, dryRun, target);
    return result;
  };
  if (!request.fn) {
    const refused = nameRefusal(request.name ?? '');
    if (refused) return deny(refusal(400, refused.code, refused.message));
  }
  const checked = checkDefinition(body);
  if (!checked.ok) return deny(refusal(400, checked.code, checked.message));
  const definition = checked.definition;
  const name = request.fn?.name ?? (request.name as string);

  if (!request.fn && (await store.get(owner, name))?.name === name) {
    return deny(refusal(409, 'name_taken', 'Another of your functions already has this name'));
  }
  if (request.fn && body.expectedLatest !== undefined && body.expectedLatest !== request.fn.latestVersion) {
    return deny(
      refusal(409, 'conflict', 'Another version was saved since that one; read the function again and retry'),
    );
  }
  const base = request.fn ? await store.latestApproved(owner, request.fn.id) : null;
  const compat = base ? compatibility(base, definition) : null;
  let major = base?.major ?? 1;
  if (request.fn && !base) major = Math.max(1, await store.maxMajor(owner, request.fn.id));
  if (base && (compat?.breaking || body.breaking)) {
    if (!body.breaking) {
      return deny(
        refusal(
          409,
          'breaking_change',
          `The change is not compatible with version ${base.version}: callers pinned to major ${base.major} could break`,
          { breaking: { input: compat?.input ?? [], output: compat?.output ?? [] }, against: base.version },
        ),
      );
    }
    major = (await store.maxMajor(owner, base.functionId)) + 1;
  }
  const version = request.fn ? request.fn.latestVersion + 1 : 1;
  const digest = await definitionDigest(definition);
  const approved = await functionsNeedNoReview(ctx, principal);
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action,
      diff: { changes: changedFields(base, definition), against: base?.version ?? null },
      effects: [
        ...(request.fn ? [] : ['function_created']),
        'version_recorded',
        approved ? 'version_approved' : 'review_required',
        ...(base && major > base.major ? ['major_started'] : []),
      ],
      preview: { name, version, major, status: approved ? 'approved' : 'proposed', digest, compatibility: compat },
    };
  }
  const id = request.fn?.id ?? crypto.randomUUID();
  const fields = {
    version,
    major,
    origin: request.origin,
    digest,
    restoredFrom: request.restoredFrom ?? null,
    authorSubject: owner,
    authorClient: principal.clientId,
    approved,
  };
  const statements = request.fn
    ? store.addVersion(owner, id, definition, fields)
    : store.create(owner, id, name, definition, fields);
  await durableCommit(ctx.db, ctx.audit, principal, { action, outcome: 'success', target: id })(statements, {
    guard: store.versionWritten(owner, id, version, digest, principal.clientId),
    detail: {
      functionId: id,
      name,
      version,
      major,
      digest,
      origin: request.origin,
      approval: approved ? 'automatic' : 'required',
      tools: definition.tools.length,
      ...(request.restoredFrom === undefined ? {} : { restoredFrom: request.restoredFrom }),
    },
  });
  const [stored, fn] = await Promise.all([store.version(owner, id, version), store.get(owner, id)]);
  if (stored && fn && stored.digest === digest && stored.authorClient === principal.clientId) {
    return { ok: true, dryRun: false, fn, version: stored, compatibility: compat };
  }
  // Nothing was written: a cap, or a racing save that took the name or the version number first.
  if (!request.fn) {
    const taken = (await store.get(owner, name))?.name === name;
    return deny(
      taken
        ? refusal(409, 'name_taken', 'Another of your functions already has this name')
        : refusal(409, 'limit_reached', 'You have the most functions allowed; delete one first'),
    );
  }
  if (fn && fn.latestVersion !== version) {
    return deny(
      refusal(409, 'conflict', 'Another version was saved at the same time; read the function again and retry'),
    );
  }
  return deny(
    refusal(
      409,
      'limit_reached',
      request.origin === 'agent' && !approved
        ? 'Too many proposals wait for review, or the function holds the most versions allowed'
        : 'The function holds the most versions allowed',
    ),
  );
}

export type DecideResult = { ok: true; version: StoredVersion } | Refusal;

/**
 * Approve or reject a proposed version, as a person, with the digest they reviewed. An approval is
 * refused to a principal that cannot decide approvals (only a person's own token can), to the
 * subject and client that wrote the version (`separation_of_duties`), and when the version is not
 * compatible with the latest approved version of its major (`breaking_change`).
 */
export async function decideVersion(
  ctx: GatewayContext,
  principal: Principal,
  fn: StoredFunction,
  number: number,
  decision: 'approved' | 'rejected',
  digest: string,
  dryRun: boolean,
): Promise<DecideResult | { ok: true; dryRun: true; preview: Record<string, unknown>; effects: string[] }> {
  const owner = principal.subject;
  const store = createFunctionStore(ctx.db, ctx.now);
  const action = decision === 'approved' ? 'gateway.function.approve' : 'gateway.function.reject';
  const target = `${fn.id}@${number}`;
  const deny = async (result: Refusal) => {
    await auditRefusal(ctx, principal, action, result.code, dryRun, target);
    return result;
  };
  const version = await store.version(owner, fn.id, number);
  if (!version) return refusal(404, 'not_found', 'No such version');
  if (decision === 'approved' && !canDecideApprovals(principal)) {
    return deny(
      refusal(403, 'principal_not_allowed', 'Only a person signed in with their own account can approve a function'),
    );
  }
  if (version.status !== 'proposed') {
    return deny(refusal(409, 'not_pending', `Version ${number} is ${version.status}, not waiting for a decision`));
  }
  if (version.digest !== digest) {
    return deny(refusal(409, 'digest_mismatch', 'The version you reviewed is not this one; read it again'));
  }
  if (decision === 'approved' && version.authorSubject === owner && version.authorClient === principal.clientId) {
    return deny(
      refusal(
        403,
        'separation_of_duties',
        'This client wrote the version, so it cannot approve it; a person approves it from another client (for example the console)',
      ),
    );
  }
  if (decision === 'approved') {
    const base = await store.latestApproved(owner, fn.id, version.major);
    const compat = base ? compatibility(base, version) : null;
    if (base && compat?.breaking) {
      return deny(
        refusal(
          409,
          'breaking_change',
          `Version ${number} is not compatible with version ${base.version}, approved since it was saved, in major ${version.major}`,
          { breaking: { input: compat.input, output: compat.output }, against: base.version },
        ),
      );
    }
  }
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      effects: decision === 'approved' ? ['version_approved'] : ['version_rejected'],
      preview: { version: number, major: version.major, status: decision },
    };
  }
  await durableCommit(ctx.db, ctx.audit, principal, { action, outcome: 'success', target })(
    [store.decide(owner, fn.id, number, decision, digest, principal)],
    {
      guard: store.hasStatus(owner, fn.id, number, decision),
      detail: { functionId: fn.id, name: fn.name, version: number, major: version.major, digest },
    },
  );
  const decided = await store.version(owner, fn.id, number);
  if (decided?.status !== decision) {
    return deny(refusal(409, 'not_pending', `Version ${number} was decided or changed at the same time`));
  }
  return { ok: true, version: decided };
}

export type RollbackResult =
  | { ok: true; dryRun: boolean; current: number | null; withdrawn: number[]; effects: string[] }
  | Refusal;

/**
 * Make `number` the current version again by withdrawing every approved version later than it (in
 * its major or a higher one). Only an approved version can be the target, so a rollback never
 * brings back code that was not callable before; withdrawn versions stop at once, including runs in progress
 * at their next nested call.
 */
export async function rollbackTo(
  ctx: GatewayContext,
  principal: Principal,
  fn: StoredFunction,
  number: number,
  dryRun: boolean,
): Promise<RollbackResult> {
  const owner = principal.subject;
  const store = createFunctionStore(ctx.db, ctx.now);
  const action = 'gateway.function.rollback';
  const version = await store.version(owner, fn.id, number);
  if (!version) return refusal(404, 'not_found', 'No such version');
  if (version.status !== 'approved') {
    await auditRefusal(ctx, principal, action, 'not_approved', dryRun, fn.id);
    return refusal(
      409,
      'not_approved',
      `Version ${number} is ${version.status}; roll back only to an approved version`,
    );
  }
  const withdrawn = await store.newerApproved(owner, fn.id, version);
  const deny = async () => {
    await auditRefusal(ctx, principal, action, 'conflict', dryRun, fn.id);
    return CHANGED_MEANWHILE;
  };
  const effects = withdrawn.length > 0 ? ['versions_withdrawn'] : [];
  if (dryRun || withdrawn.length === 0) return { ok: true, dryRun, current: number, withdrawn, effects };
  await durableCommit(ctx.db, ctx.audit, principal, { action, outcome: 'success', target: fn.id })(
    [store.rollback(owner, fn.id, version, principal)],
    {
      guard: store.hasStatus(owner, fn.id, number, 'approved'),
      detail: { functionId: fn.id, name: fn.name, version: number, withdrawn: withdrawn.join(',') },
    },
  );
  const target = await store.version(owner, fn.id, number);
  if (target?.status !== 'approved' || (await stillThere(store, owner, fn.id, withdrawn))) return deny();
  return { ok: true, dryRun, current: number, withdrawn, effects };
}

/** Whether one of the versions a rollback withdraws is approved still: a racing change won. */
async function stillThere(
  store: ReturnType<typeof createFunctionStore>,
  owner: string,
  functionId: string,
  withdrawn: readonly number[],
): Promise<boolean> {
  const approved = await store.newerApproved(owner, functionId, { version: 0, major: 0 });
  return withdrawn.some((version) => approved.includes(version));
}

/**
 * Withdraw the only approved version of a function: it cannot be called until another version is
 * saved or approved. For an agent undoing its first version.
 */
export async function withdrawOnly(
  ctx: GatewayContext,
  principal: Principal,
  fn: StoredFunction,
  number: number,
  dryRun: boolean,
): Promise<RollbackResult> {
  const owner = principal.subject;
  const store = createFunctionStore(ctx.db, ctx.now);
  const answer = { ok: true as const, dryRun, current: null, withdrawn: [number], effects: ['versions_withdrawn'] };
  if (dryRun) return answer;
  const action = 'gateway.function.rollback';
  await durableCommit(ctx.db, ctx.audit, principal, { action, outcome: 'success', target: fn.id })(
    [store.withdrawOnly(owner, fn.id, number, principal)],
    {
      guard: store.hasStatus(owner, fn.id, number, 'withdrawn'),
      detail: { functionId: fn.id, name: fn.name, withdrawn: String(number) },
    },
  );
  if (!(await stillThere(store, owner, fn.id, [number]))) return answer;
  await auditRefusal(ctx, principal, action, 'conflict', dryRun, fn.id);
  return CHANGED_MEANWHILE;
}

const CHANGED_MEANWHILE = refusal(409, 'conflict', 'The function changed at the same time; read it again and retry');

/** Delete a function and every version of it. */
export async function deleteFunction(
  ctx: GatewayContext,
  principal: Principal,
  fn: StoredFunction,
  dryRun: boolean,
): Promise<{ ok: true; effects: string[] }> {
  const store = createFunctionStore(ctx.db, ctx.now);
  if (dryRun) return { ok: true, effects: ['function_deleted', 'versions_deleted'] };
  await durableCommit(ctx.db, ctx.audit, principal, {
    action: 'gateway.function.remove',
    outcome: 'success',
    target: fn.id,
  })(store.remove(principal.subject, fn.id), { detail: { functionId: fn.id, name: fn.name } });
  return { ok: true, effects: ['function_deleted', 'versions_deleted'] };
}

/** The definition of a stored version, to save it again (a restore) or test it. */
export function definitionOf(version: StoredVersion): FunctionDefinition {
  return {
    description: version.description,
    language: version.language,
    source: version.source,
    inputSchema: version.inputSchema,
    outputSchema: version.outputSchema,
    tools: version.tools,
    timeoutMs: version.timeoutMs,
    maxToolCalls: version.maxToolCalls,
  };
}
