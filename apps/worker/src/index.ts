import {
  BUILTIN_SKILL_FILES,
  createGatewayApp,
  createStaticSkillProvider,
  type GatewayConfig,
  parseConfig,
  type SkillProvider,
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
  DEPLOY_ENV?: string;
  APP_VERSION?: string;
  APP_COMMIT?: string;
}

const VERSION = '0.0.0-development';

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
    env.APP_VERSION,
  ]);
  if (cached?.key === key) return cached.app;
  const config: GatewayConfig = parseConfig(env as unknown as Record<string, string | undefined>, { version: VERSION });
  skillsPromise ??= createStaticSkillProvider(BUILTIN_SKILL_FILES).catch((error: unknown) => {
    skillsPromise = undefined; // let the next request retry instead of failing forever
    throw error;
  });
  const app = skillsPromise.then((skills) => createGatewayApp({ config, skills }));
  const entry = { key, app };
  // A failed build clears only its own cache entry, never one a later request already rebuilt.
  app.catch(() => {
    if (cached === entry) cached = undefined;
  });
  cached = entry;
  return app;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let app: App;
    try {
      app = await appFor(env);
    } catch (error) {
      // Startup covers configuration parsing and loading skills; both retry on the next request.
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
