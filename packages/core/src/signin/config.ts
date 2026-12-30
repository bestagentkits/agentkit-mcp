/**
 * Community sign-in (ADR 0080): a self-hosted gateway signs people in with GitHub or Google through
 * its own small OAuth 2.1 authorization server, without an AgentKit account.
 */

export type ProviderId = 'github' | 'google';

export const PROVIDER_IDS: readonly ProviderId[] = ['github', 'google'];
export const PROVIDER_NAMES: Record<ProviderId, string> = { github: 'GitHub', google: 'Google' };

/** Path of the authorization server on the gateway's own origin; its issuer is `<origin>/signin`. */
export const SIGNIN_PATH = '/signin';
export const SIGNIN_METADATA_PATH = `/.well-known/oauth-authorization-server${SIGNIN_PATH}`;
/** The web console's reserved public client; dynamic registration can never obtain this id. */
export const SIGNIN_CONSOLE_CLIENT_ID = 'agentkit-mcp-console';
/** The built-in page that decides held calls. */
export const SIGNIN_APPROVALS_CLIENT_ID = 'agentkit-mcp-approvals';

export interface ProviderCredentials {
  clientId: string;
  /** Not enumerable, so a configuration that is logged never prints it. */
  clientSecret: string;
}

export interface SigninConfig {
  issuer: string;
  providers: Partial<Record<ProviderId, ProviderCredentials>>;
  /** Lower-case verified emails and `github:<id>` / `google:<id>` account ids. */
  allowed: ReadonlySet<string>;
}

const ENTRY = /^(?:[^\s@,:]+@[^\s@,:]+\.[^\s@,:]+|github:\d{1,20}|google:\d{1,64})$/;

/** `undefined` when no provider is configured. Errors name variables, never their values. */
export function parseSignin(env: Record<string, string | undefined>, resourceUrl: string): SigninConfig | undefined {
  const providers: SigninConfig['providers'] = {};
  for (const id of PROVIDER_IDS) {
    const prefix = `SIGNIN_${id.toUpperCase()}_CLIENT`;
    const clientId = env[`${prefix}_ID`]?.trim();
    const secret = env[`${prefix}_SECRET`]?.trim();
    if (!clientId && !secret) continue;
    if (!clientId || !secret) throw new Error(`${prefix}_ID and ${prefix}_SECRET must be set together`);
    const credentials = { clientId } as ProviderCredentials;
    Object.defineProperty(credentials, 'clientSecret', { value: secret, enumerable: false });
    providers[id] = credentials;
  }
  if (Object.keys(providers).length === 0) return undefined;
  const entries = (env.SIGNIN_ALLOWED_USERS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(
      'Community sign-in needs SIGNIN_ALLOWED_USERS: a comma separated list of emails, github:<id> or google:<id>',
    );
  }
  const invalid = entries.findIndex((entry) => !ENTRY.test(entry));
  if (invalid !== -1) {
    throw new Error(`SIGNIN_ALLOWED_USERS entry ${invalid + 1} must be an email, github:<id> or google:<id>`);
  }
  return { issuer: `${new URL(resourceUrl).origin}${SIGNIN_PATH}`, providers, allowed: new Set(entries) };
}

/** Whether a subject belongs to this server; no other issuer may mint one. */
export function isCommunitySubject(subject: string): boolean {
  return /^(?:github|google):/.test(subject);
}

export function mayUse(config: SigninConfig, subject: string, email: string | null): boolean {
  if (!config.providers[subject.split(':')[0] as ProviderId]) return false;
  return config.allowed.has(subject) || (email !== null && config.allowed.has(email.toLowerCase()));
}
