import {
  BUILTIN_SKILL_FILES,
  createCompositeSkillProvider,
  createGatewayApp,
  createStaticSkillProvider,
  type GatewayConfig,
  parseConfig,
  type SkillProvider,
  type SkillxConfig,
  type SqlDatabase,
  skillx,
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
/**
 * Per-attempt SkillX timeout. A refresh makes several requests in a row, so one refresh can outlast
 * the composite's 5 s listing budget; that request then serves the built-ins, and the refresh keeps
 * running under `ctx.waitUntil` so a later request finds the package loaded.
 */
const SKILLX_TIMEOUT_MS = 4_000;
const WARN_INTERVAL_MS = 60_000;
const lastWarned = new Map<string, number>();

/** A warning that names what failed but never a credential; repeated causes are logged once a minute. */
function warnOnce(key: string, message: string, error?: unknown): void {
  const at = Date.now();
  if (at - (lastWarned.get(key) ?? Number.NEGATIVE_INFINITY) < WARN_INTERVAL_MS) return;
  lastWarned.set(key, at);
  const detail = error instanceof skillx.SkillxError ? error.message : error instanceof Error ? error.name : undefined;
  console.warn(message, ...(detail ? [detail] : []));
}

/** Built-ins first, so they win every URI collision; SkillX failures degrade to the built-ins. */
function withSkillx(builtin: SkillProvider, settings: SkillxConfig | undefined): SkillProvider {
  if (!settings) return builtin;
  const client = new skillx.SkillxClient({ baseUrl: settings.baseUrl, timeoutMs: SKILLX_TIMEOUT_MS });
  const remote = skillx.createSkillxSkillProvider({
    client,
    packages: settings.packages,
    onRefresh: (refresh) => liveContext?.waitUntil(refresh),
    onError: (identity, error) => warnOnce(`package:${identity}`, `SkillX package ${identity} is unavailable`, error),
  });
  return createCompositeSkillProvider({
    providers: [builtin, remote],
    onError: (_index, error) =>
      warnOnce('source', 'SkillX skills are unavailable; serving built-in skills and retrying later', error),
    onShadowed: (uri) => warnOnce(`shadow:${uri}`, `SkillX skill ${uri} is hidden by a built-in skill`),
  });
}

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
    createGatewayApp({ config, skills: withSkillx(builtin, config.skillx), db }),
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
