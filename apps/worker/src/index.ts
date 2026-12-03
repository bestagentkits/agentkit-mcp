import {
  BUILTIN_SKILL_FILES,
  createGatewayApp,
  createStaticSkillProvider,
  type GatewayConfig,
  parseConfig,
  type SkillProvider,
  type SqlDatabase,
  withSkillxSkills,
} from '@agentkit-mcp/core';

/** Worker bindings. String vars come from wrangler.jsonc; secrets from `wrangler secret`. */
export interface Env {
  MCP_RESOURCE_URL: string;
  OAUTH_ISSUER: string;
  OAUTH_JWKS_URL?: string;
  AUTH_MODE?: string;
  ALLOWED_HOSTS?: string;
  ALLOWED_ORIGINS?: string;
  MODULES?: string;
  /** D1 database for the gateway module (connections, catalog, approvals, policies, audit). */
  DB?: SqlDatabase;
  /** Secret: JSON keyring sealing upstream credentials. Never logged. */
  DATA_ENCRYPTION_KEYS?: string;
  DATA_ENCRYPTION_KEY_ID?: string;
  UPSTREAM_ALLOW_PRIVATE_NETWORKS?: string;
  UPSTREAM_REQUIRE_TOOL_APPROVAL?: string;
  UPSTREAM_MAX_RESULT_BYTES?: string;
  /** Comma-separated exact SkillX pins served next to the built-in skills. */
  SKILLX_PACKAGES?: string;
  SKILLX_BASE_URL?: string;
  /** Refused by the config until per-caller entitlement leases exist; declared so it is detected. */
  SKILLX_TOKEN?: string;
  DEPLOY_ENV?: string;
  APP_VERSION?: string;
  APP_COMMIT?: string;
}

const VERSION = '0.0.0-development';

/** The part of the Workers execution context this adapter uses. */
interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * The context of the request this isolate started most recently. Concurrent requests may hand a
 * refresh to another live request's context, which keeps the isolate alive just as well; the
 * provider ignores a `waitUntil` that throws because that request already ended.
 */
let liveContext: WaitUntil | undefined;

type App = ReturnType<typeof createGatewayApp>;
let cached: { key: string; app: Promise<App> } | undefined;
let skillsPromise: Promise<SkillProvider> | undefined;

/** Build the app once per isolate and per configuration; the MCP server itself is built per request. */
function appFor(env: Env): Promise<App> {
  const key = JSON.stringify([
    env.MCP_RESOURCE_URL,
    env.OAUTH_ISSUER,
    env.OAUTH_JWKS_URL,
    env.AUTH_MODE,
    env.ALLOWED_HOSTS,
    env.ALLOWED_ORIGINS,
    env.MODULES,
    env.DATA_ENCRYPTION_KEYS,
    env.DATA_ENCRYPTION_KEY_ID,
    env.UPSTREAM_ALLOW_PRIVATE_NETWORKS,
    env.UPSTREAM_REQUIRE_TOOL_APPROVAL,
    env.UPSTREAM_MAX_RESULT_BYTES,
    env.SKILLX_PACKAGES,
    env.SKILLX_BASE_URL,
    Boolean(env.SKILLX_TOKEN),
    env.APP_VERSION,
  ]);
  if (cached?.key === key) return cached.app;
  const { DB: db, ...vars } = env;
  const config: GatewayConfig = parseConfig(vars as unknown as Record<string, string | undefined>, {
    version: VERSION,
  });
  skillsPromise ??= createStaticSkillProvider(BUILTIN_SKILL_FILES).catch((error: unknown) => {
    skillsPromise = undefined; // let the next request retry instead of failing forever
    throw error;
  });
  const app = skillsPromise.then((builtin) =>
    createGatewayApp({
      config,
      // SkillX refreshes outlive the request that started them; keep the isolate alive for them.
      skills: withSkillxSkills(builtin, config.skillx, { onRefresh: (refresh) => liveContext?.waitUntil(refresh) }),
      db,
    }),
  );
  const entry = { key, app };
  // A failed build clears only its own cache entry, never one a later request already rebuilt.
  app.catch(() => {
    if (cached === entry) cached = undefined;
  });
  cached = entry;
  return app;
}

export default {
  async fetch(request: Request, env: Env, ctx?: WaitUntil): Promise<Response> {
    liveContext = ctx;
    let app: App;
    try {
      app = await appFor(env);
    } catch (error) {
      // Startup covers configuration parsing and loading skills; both retry on the next request.
      // Configuration errors name the variable and an entry position, never a value or a secret.
      console.error('gateway startup error', error instanceof Error ? error.message : 'unknown');
      return Response.json(
        {
          error: {
            code: 'unavailable',
            message: 'Gateway failed to start (configuration or skills); see the deployment logs.',
          },
        },
        { status: 503, headers: { 'Retry-After': '5' } },
      );
    }
    return app.fetch(request);
  },
};
