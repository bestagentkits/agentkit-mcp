import {
  BUILTIN_SKILL_FILES,
  createCompositeSkillProvider,
  createGatewayApp,
  createStaticSkillProvider,
  type GatewayConfig,
  gatewayModule,
  type ModuleServices,
  parseConfig,
  type SkillProvider,
  type SkillxConfig,
  type SqlDatabase,
  skillx,
  sqlAuditSink,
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
  /** Comma-separated exact SkillX pins served next to the built-in skills. */
  SKILLX_PACKAGES?: string;
  SKILLX_BASE_URL?: string;
  /** Refused by the config until per-caller entitlement leases exist; declared so it is detected. */
  SKILLX_TOKEN?: string;
  /**
   * Most upstream catalogs one cron run refreshes (1 to 100). Unset keeps the gateway default,
   * which fits the Workers Free per-invocation budget; raise it on Workers Paid.
   */
  SCHEDULED_REFRESH_LIMIT?: string;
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

/** Parse the string variables; the database binding is never part of the configuration. */
function configFor(env: Env): GatewayConfig {
  const { DB: _db, ...vars } = env;
  return parseConfig(vars as unknown as Record<string, string | undefined>, { version: VERSION });
}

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
    env.SKILLX_PACKAGES,
    env.SKILLX_BASE_URL,
    Boolean(env.SKILLX_TOKEN),
    env.APP_VERSION,
  ]);
  if (cached?.key === key) return cached.app;
  const db = env.DB;
  const config = configFor(env);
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

/** The part of a Workers cron trigger event this adapter uses. */
export interface ScheduledEvent {
  /** When the trigger was scheduled to fire, in Unix milliseconds. */
  scheduledTime: number;
  cron: string;
}

/** Scheduled runs never authenticate a request; module routes are not mounted on this path. */
const noRequestAuth: ModuleServices['authenticate'] = async () =>
  Response.json({ error: { code: 'unauthorized', message: 'Not available to scheduled runs' } }, { status: 401 });

/**
 * One cron run: purge expired audit events and rate limit counters, then refresh due upstream
 * catalogs (when the gateway module is enabled), at most `SCHEDULED_REFRESH_LIMIT` of them. Bounded
 * by the gateway's per-run limits, and safe to overlap with a slow previous run. Throws after both steps when one failed, so the invocation
 * shows as failed in Workers Observability; errors are logged by name only.
 */
async function runMaintenance(env: Env, scheduledTime: number): Promise<void> {
  if (!env.DB) {
    console.warn('scheduled maintenance skipped: no DB binding');
    return;
  }
  let config: GatewayConfig;
  try {
    config = configFor(env);
  } catch (error) {
    console.error('scheduled maintenance configuration error', error instanceof Error ? error.message : 'unknown');
    throw new Error('Scheduled maintenance could not parse the configuration');
  }
  const services: ModuleServices = { config, db: env.DB, audit: sqlAuditSink(env.DB), authenticate: noRequestAuth };
  const result = await gatewayModule.runScheduled(services, { now: scheduledTime });
  console.log(
    JSON.stringify({
      type: 'scheduled_maintenance',
      refresh: result.refresh,
      purge: result.purge,
      failed: result.failed,
    }),
  );
  if (result.failed.length > 0) throw new Error(`Scheduled maintenance failed: ${result.failed.join(', ')}`);
}

export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: WaitUntil): Promise<void> {
    ctx.waitUntil(runMaintenance(env, event.scheduledTime));
  },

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
