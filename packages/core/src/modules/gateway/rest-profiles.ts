import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { TOOL_NAME } from '../../catalog/index.js';
import {
  DEFAULT_EXPOSURE_MODE,
  DEFAULT_HYBRID_LIMIT,
  type EXPOSURE_MODES,
  type ExposureProfile,
  MAX_HYBRID_LIMIT,
  MAX_PROFILE_CONNECTIONS,
  MAX_PROFILE_TOOLS,
  MAX_PROFILES_PER_OWNER,
  PROFILE_NAME,
  type ProfileFields,
  type ProfileWriteResult,
} from './profile-store.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, readBody } from './rest-helpers.js';
import { budgetScope } from './service-tenants.js';

const ToolRefs = z.array(z.string().max(200));
const Mode = z.enum(['on_demand', 'direct', 'hybrid']) satisfies z.ZodType<(typeof EXPOSURE_MODES)[number]>;
const HybridLimit = z.number().int().min(0).max(MAX_HYBRID_LIMIT);

export const NewProfileBody = z
  .object({
    name: z.string().max(32),
    mode: Mode.default(DEFAULT_EXPOSURE_MODE),
    hybridLimit: HybridLimit.default(DEFAULT_HYBRID_LIMIT),
    connections: z.array(z.string().max(64)).max(MAX_PROFILE_CONNECTIONS).nullable().default(null),
    tools: ToolRefs.max(MAX_PROFILE_TOOLS).nullable().default(null),
    pinned: ToolRefs.max(MAX_HYBRID_LIMIT).default([]),
    isDefault: z.boolean().optional(),
  })
  .strict();

export const ProfilePatch = z
  .object({
    name: z.string().max(32).optional(),
    mode: Mode.optional(),
    hybridLimit: HybridLimit.optional(),
    connections: z.array(z.string().max(64)).max(MAX_PROFILE_CONNECTIONS).nullable().optional(),
    tools: ToolRefs.max(MAX_PROFILE_TOOLS).nullable().optional(),
    pinned: ToolRefs.max(MAX_HYBRID_LIMIT).optional(),
    isDefault: z.boolean().optional(),
    revision: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('The revision last read; the change is refused with 409 `conflict` when the profile changed since'),
  })
  .strict()
  .refine(
    ({ revision: _revision, ...body }) => Object.values(body).some((value) => value !== undefined),
    'nothing to update',
  );

export const PROFILE_WRITE_FAILURES = {
  not_found: [404, 'No such profile'],
  name_taken: [409, 'Another of your profiles already has this name'],
  limit_reached: [409, `You already have ${MAX_PROFILES_PER_OWNER} profiles, the most allowed; delete one first`],
  conflict: [409, 'The profile changed since that revision; read it again and retry'],
} as const;

/** A profile as shown to its owner; the built-in default is marked and has no id. */
export function profileView(profile: ExposureProfile) {
  return {
    id: profile.id,
    name: profile.name,
    builtIn: profile.id === null,
    isDefault: profile.isDefault,
    mode: profile.mode,
    hybridLimit: profile.hybridLimit,
    connections: profile.connections,
    tools: profile.tools,
    pinned: profile.pinned,
    // Every write raises updatedAt, so it doubles as the revision; 0 for the built-in default.
    revision: profile.updatedAt ?? 0,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

const unique = (items: readonly string[]) => [...new Set(items)];

type ListField = 'connections' | 'tools' | 'pinned';
const ALL_LISTS: ReadonlySet<ListField> = new Set(['connections', 'tools', 'pinned']);

/**
 * Check a complete set of profile fields: the name's shape, that the pinned tools fit in the hybrid
 * limit, and, for the lists in `verify` (the ones being written), every connection id and
 * `<connectionId>/<toolName>` reference against the owner's connections. A list kept from the stored
 * profile is not re-checked, so deleting a connection never blocks an unrelated change; its stale
 * entries simply match nothing. Returns the fields with duplicates removed, or the 400 to send.
 */
async function checkFields(
  c: ApiContext,
  fields: ProfileFields,
  verify: ReadonlySet<ListField> = ALL_LISTS,
): Promise<ProfileFields | Response> {
  if (!PROFILE_NAME.test(fields.name)) {
    return apiError(
      c,
      400,
      'invalid_name',
      'name must start with a lowercase letter and use only a-z, 0-9, "_" and "-" (at most 32 characters)',
    );
  }
  const connections = fields.connections === null ? null : unique(fields.connections);
  const tools = fields.tools === null ? null : unique(fields.tools);
  const pinned = unique(fields.pinned);
  if (pinned.length > fields.hybridLimit) {
    return apiError(c, 400, 'invalid_request', `pinned may hold at most hybridLimit (${fields.hybridLimit}) tools`);
  }
  if (verify.size === 0) return { ...fields, connections, tools, pinned };
  const owned = new Set((await c.var.gateway.connections.list(c.var.principal.subject)).map((conn) => conn.id));
  if (verify.has('connections') && connections?.some((id) => !owned.has(id))) {
    return apiError(c, 400, 'invalid_target', 'connections must list only your connection ids');
  }
  const validReference = (ref: string) => {
    const slash = ref.indexOf('/');
    return slash > 0 && owned.has(ref.slice(0, slash)) && TOOL_NAME.test(ref.slice(slash + 1));
  };
  if (
    (verify.has('tools') && tools?.some((ref) => !validReference(ref))) ||
    (verify.has('pinned') && pinned.some((ref) => !validReference(ref)))
  ) {
    return apiError(
      c,
      400,
      'invalid_target',
      'tools and pinned must list <connectionId>/<toolName> references to your own connections',
    );
  }
  return { ...fields, connections, tools, pinned };
}

/** Answer a store write: the profile, or the matching refusal (audited when a cap refused it). */
async function answerWrite(
  c: ApiContext,
  action: string,
  result: ProfileWriteResult,
  status: 200 | 201,
  target?: string,
): Promise<Response> {
  const { gateway, principal } = c.var;
  if (!result.ok) {
    if (result.reason === 'limit_reached' || result.reason === 'conflict') {
      await gateway.audit.record(principal, {
        action,
        outcome: 'denied',
        ...(target !== undefined ? { target } : {}),
        detail: { reason: result.reason },
      });
    }
    const [code, message] = PROFILE_WRITE_FAILURES[result.reason];
    return apiError(c, code, result.reason, message);
  }
  const { profile } = result;
  await gateway.audit.record(principal, {
    action,
    outcome: 'success',
    target: profile.id ?? target ?? '',
    detail: {
      name: profile.name,
      mode: profile.mode,
      isDefault: profile.isDefault,
      hybridLimit: profile.hybridLimit,
      connections: profile.connections?.length ?? null,
      tools: profile.tools?.length ?? null,
      pinned: profile.pinned.length,
    },
  });
  return c.json({ profile: profileView(profile) }, status);
}

/**
 * Exposure profile routes; mounted behind the `mcp:manage` gate, owner-scoped, and changed only by
 * a token without `mcp:invoke` (the shared separation of duties and management rate limits apply).
 * MCP requests use the owner's default profile, or the built-in one while none is stored.
 */
export function registerProfileRoutes(api: Hono<ApiEnv>): void {
  api.get('/profiles', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const owner = c.var.principal.subject;
    const [listed, effective] = await Promise.all([
      c.var.gateway.profiles.list(owner, page),
      c.var.gateway.profiles.effective(owner),
    ]);
    return c.json({
      items: listed.items.map(profileView),
      nextOffset: listed.nextOffset,
      effective: profileView(effective),
    });
  });

  api.get('/profiles/:id', async (c) => {
    const profile = await c.var.gateway.profiles.get(c.var.principal.subject, c.req.param('id'));
    return profile ? c.json({ profile: profileView(profile) }) : apiError(c, 404, 'not_found', 'No such profile');
  });

  api.post('/profiles', async (c) => {
    const body = await readBody(c, NewProfileBody);
    if (body instanceof Response) return body;
    const { isDefault, ...rest } = body;
    const fields = await checkFields(c, rest);
    if (fields instanceof Response) return fields;
    const { principal } = c.var;
    const result = await c.var.gateway.profiles.create(
      principal.subject,
      fields,
      isDefault === true,
      budgetScope(principal),
    );
    return answerWrite(c, 'gateway.profile.add', result, 201);
  });

  api.patch('/profiles/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const body = await readBody(c, ProfilePatch);
    if (body instanceof Response) return body;
    const current = await gateway.profiles.get(principal.subject, id);
    if (!current) return apiError(c, 404, 'not_found', 'No such profile');
    // A stale revision is refused before any check, so the answer never depends on the stale fields.
    if (body.revision !== undefined && body.revision !== current.updatedAt) {
      return answerWrite(c, 'gateway.profile.update', { ok: false, reason: 'conflict' }, 200, id);
    }
    const changed = new Set(
      (['connections', 'tools', 'pinned'] as const).filter(
        (field) => body[field] !== undefined && body[field] !== null,
      ),
    );
    const fields = await checkFields(
      c,
      {
        name: body.name ?? current.name,
        mode: body.mode ?? current.mode,
        hybridLimit: body.hybridLimit ?? current.hybridLimit,
        connections: body.connections === undefined ? current.connections : body.connections,
        tools: body.tools === undefined ? current.tools : body.tools,
        pinned: body.pinned ?? current.pinned,
      },
      changed,
    );
    if (fields instanceof Response) return fields;
    const result = await gateway.profiles.update(principal.subject, id, fields, body.isDefault, body.revision);
    return answerWrite(c, 'gateway.profile.update', result, 200, id);
  });

  api.delete('/profiles/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    if (!(await gateway.profiles.remove(principal.subject, id))) {
      return apiError(c, 404, 'not_found', 'No such profile');
    }
    await gateway.audit.record(principal, { action: 'gateway.profile.remove', outcome: 'success', target: id });
    return c.body(null, 204);
  });
}
