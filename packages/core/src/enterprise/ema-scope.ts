import type { Principal } from '../auth/principal.js';
import type { GatewayContext } from '../modules/gateway/context.js';
import { BUILTIN_DEFAULT_PROFILE, type ExposureProfile } from '../modules/gateway/profile-store.js';
import type { UpstreamConnection } from '../upstream/connection-model.js';
import type { ConsentedPolicy } from './ema-model.js';

/** The HTTPS origin of a stored connection URL, or null when it cannot be parsed. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** A profile that exposes no connection, for every fail-closed case. */
const EXPOSES_NOTHING: ExposureProfile = { ...BUILTIN_DEFAULT_PROFILE, connections: [] };

/** The owner's profile called `name`, or one that exposes nothing when it is gone (fail closed). */
async function namedProfile(ctx: GatewayContext, owner: string, name: string): Promise<ExposureProfile> {
  const row = await ctx.db
    .prepare('SELECT id FROM exposure_profiles WHERE owner = ? AND name = ?')
    .bind(owner, name)
    .first<{ id: string }>();
  const profile = row ? await ctx.profiles.get(owner, row.id) : null;
  return profile ?? EXPOSES_NOTHING;
}

/**
 * The gateway context an enterprise principal's request runs with: the linked user's own context,
 * narrowed by the organization's policy for the link's role, itself narrowed to what the linked
 * person consented to (see `consentedPolicy`): a server or profile the organization added after the
 * consent is not reached until the person consents again.
 * - Only connections whose upstream origin the role approves (`servers`) exist for the request:
 *   listing, reading by id or name, diagnosing and refreshing see no other connection.
 * - The exposure profile is the role's named profile of the user (or the user's default), with its
 *   connections narrowed to those approved, so discovery, direct tools, `mcp_call_tool` and federated
 *   content (which all read the effective profile) reach nothing else.
 * Everything else (the user's policies, approvals, quarantine, rate limits) applies unchanged: an
 * organization can narrow what the user set up, never widen it. A grant whose policy is gone reaches
 * nothing, and so does a role that now names another profile than the one consented to. Other
 * principals get the context unchanged.
 */
export async function enterpriseScopedContext(ctx: GatewayContext, principal: Principal): Promise<GatewayContext> {
  if (principal.kind !== 'enterprise') return ctx;
  const ref = principal.enterprise;
  const policy: ConsentedPolicy | null =
    ref && ctx.enterprise ? await ctx.enterprise.store.grantPolicy(ref.orgId, ref.linkId) : null;
  const servers = new Set(policy?.servers ?? []);
  const approved = (connection: UpstreamConnection | null): connection is UpstreamConnection => {
    if (!connection) return false;
    const origin = originOf(connection.url);
    return origin !== null && servers.has(origin);
  };
  const base = ctx.connections;
  const connections: GatewayContext['connections'] = {
    ...base,
    async list(owner) {
      return (await base.list(owner)).filter(approved);
    },
    async get(owner, id) {
      const connection = await base.get(owner, id);
      return approved(connection) ? connection : null;
    },
    async getByName(owner, name) {
      const connection = await base.getByName(owner, name);
      return approved(connection) ? connection : null;
    },
  };
  const profiles: GatewayContext['profiles'] = {
    ...ctx.profiles,
    async effective(owner) {
      const profile = !policy?.profileConsented
        ? EXPOSES_NOTHING
        : policy.profile
          ? await namedProfile(ctx, owner, policy.profile)
          : await ctx.profiles.effective(owner);
      const ids = (await connections.list(owner)).map((connection) => connection.id);
      return {
        ...profile,
        connections: profile.connections === null ? ids : profile.connections.filter((id) => ids.includes(id)),
      };
    },
  };
  return { ...ctx, connections, profiles };
}
