import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import { createTokenVerifier } from '../src/auth/verifier.js';
import { type GatewayConfig, parseConfig } from '../src/config.js';
import { createGatewayApp, type GatewayAppDeps } from '../src/http-app.js';
import { builtinSkillFiles } from '../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../src/skills/skill-provider.js';

export const RESOURCE = 'https://gw.test/mcp';
export const ISSUER = 'https://as.test';

export async function createTestIssuer() {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'ES256' };
  const keySet = createLocalJWKSet({ keys: [jwk] });
  async function sign(
    claims: JWTPayload & { scope?: string } = {},
    opts: { expiresIn?: string | number; typ?: string } = {},
  ) {
    const { iss = ISSUER, aud = RESOURCE, sub = 'user-1', ...rest } = claims;
    return new SignJWT({ client_id: 'client-1', scope: 'skills:read', ...rest })
      .setProtectedHeader({ alg: 'ES256', typ: opts.typ ?? 'at+jwt', kid: 'test-key' })
      .setIssuer(iss)
      .setAudience(aud)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime(opts.expiresIn ?? '5m')
      .sign(privateKey);
  }
  return { keySet, sign };
}

export async function createTestApp(
  overrides: Record<string, string> = {},
  deps: Pick<
    GatewayAppDeps,
    | 'db'
    | 'modules'
    | 'audit'
    | 'trackWork'
    | 'otlpFetch'
    | 'listen'
    | 'artifactStorage'
    | 'skillxClient'
    | 'consoleAssets'
    | 'consoleNow'
    | 'consoleFetch'
    | 'signinFetch'
  > & {
    /** Wraps the test issuer's verifier, for example to simulate a key-set outage. */
    wrapVerifier?: (verify: (token: string) => Promise<AuthInfo>) => (token: string) => Promise<AuthInfo>;
  } = {},
) {
  const config: GatewayConfig = parseConfig(
    {
      MCP_RESOURCE_URL: RESOURCE,
      OAUTH_ISSUER: ISSUER,
      AUTH_MODE: 'required',
      DEPLOY_ENV: 'test',
      // The approval tests need calls that are held; `gateway-permission-preset.test.ts` covers the
      // shipped default, `automatic`.
      PERMISSION_PRESET: 'review',
      ...overrides,
    },
    { version: '0.0.0-test' },
  );
  const issuer = await createTestIssuer();
  const verifier = createTokenVerifier(config, issuer.keySet);
  const skills = await createStaticSkillProvider(builtinSkillFiles(config));
  const { wrapVerifier, ...appDeps } = deps;
  const verifyAccessToken = wrapVerifier ? wrapVerifier(verifier.verifyAccessToken) : verifier.verifyAccessToken;
  const app = createGatewayApp({ config, skills, verifyAccessToken, ...appDeps });
  const fetchApp = async (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    app.fetch(new Request(input, init));
  return { app, config, issuer, fetchApp };
}

export async function connectClient(
  fetchApp: typeof fetch | ((i: string | URL | Request, init?: RequestInit) => Promise<Response>),
  token?: string,
) {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    fetch: fetchApp as typeof fetch,
    ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
  });
  await client.connect(transport);
  return client;
}

export function rpc(method: string, params: Record<string, unknown> = {}, id = 1) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', host: 'gw.test' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  };
}
