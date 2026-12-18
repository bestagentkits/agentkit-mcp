import { createOAuthClient } from '../../upstream/oauth-client.js';
import { OAuthFlowError } from '../../upstream/oauth-http.js';
import { UpstreamError } from '../../upstream/upstream-error.js';
import {
  type AuthorizerDeps,
  obtainFailure,
  pausedError,
  type RequestAuthorizer,
  singleFlight,
  TOKEN_SKEW_MS,
} from './authorizer-contract.js';
import type { OAuthClientCredentials, ProtocolCredential } from './credential.js';
import { type SignableRequest, signSigV4, signTemplate } from './hmac-signing.js';
import { cookieAuthorizer, loginAuthorizer } from './login-adapter.js';
import type { SessionKey } from './session-store.js';

export type { AuthorizerDeps, RequestAuthorizer } from './authorizer-contract.js';

function oauthClientCredentials(credential: OAuthClientCredentials, deps: AuthorizerDeps): RequestAuthorizer {
  const key: SessionKey = { ...deps.key, kind: 'oauth' };
  const client = createOAuthClient(deps.fetch, deps.now);
  let token: string | null = null;
  let retried = false;
  // Failures recorded for this session, and whether `token` was obtained by this call: an API that
  // refuses a token it was just issued counts as a failure, so repeated refusals pause.
  let failures = 0;
  let fresh = false;

  /** One token request; a refusal is recorded (and may pause) before it is thrown. */
  async function requestToken(previous: number): Promise<string> {
    let issued: Awaited<ReturnType<typeof client.clientCredentials>>;
    try {
      issued = await client.clientCredentials({
        tokenEndpoint: credential.tokenUrl,
        client: {
          id: credential.clientId,
          secret: credential.clientSecret,
          authMethod: credential.authMethod,
          registration: 'preregistered',
        },
        ...(credential.scope ? { scope: credential.scope } : {}),
        ...(credential.audience ? { audience: credential.audience } : {}),
      });
    } catch (error) {
      // A refused destination is the configuration's, not the provider's: nothing was contacted,
      // so it never counts toward the pause.
      if (error instanceof OAuthFlowError && error.code === 'blocked_destination') {
        throw new UpstreamError('blocked_destination', 'The token endpoint destination is refused');
      }
      if (error instanceof OAuthFlowError && error.code !== 'token_request_failed') {
        await deps.sessions.noteFailure(key, previous);
        throw new UpstreamError(
          'auth_required',
          `The token endpoint refused the client credentials (${error.code}); check or replace the stored credential`,
        );
      }
      if (error instanceof OAuthFlowError) {
        await deps.sessions.noteFailure(key, previous);
        throw new UpstreamError('auth_required', 'The token endpoint did not issue an access token');
      }
      throw obtainFailure(error, 'token endpoint');
    }
    await deps.sessions.write(key, { accessToken: issued.accessToken }, issued.expiresAt ?? null);
    return issued.accessToken;
  }

  async function obtain(): Promise<string> {
    const stored = await deps.sessions.read<{ accessToken: string }>(key);
    const now = deps.now();
    failures = stored.failures;
    if (stored.value && (stored.expiresAt === null || stored.expiresAt - TOKEN_SKEW_MS > now)) {
      deps.secrets.push(stored.value.accessToken);
      fresh = false;
      return stored.value.accessToken;
    }
    if (stored.retryAfter !== null && stored.retryAfter > now)
      throw pausedError('The token request', stored.retryAfter, now);
    const issued = await singleFlight(key, () => requestToken(stored.failures));
    deps.secrets.push(issued);
    fresh = true;
    return issued;
  }

  return {
    async authorize(request) {
      token ??= await obtain();
      request.headers.set('authorization', `Bearer ${token}`);
    },
    async absorb(response) {
      if (response.status === 401 || failures === 0) return;
      failures = 0;
      await deps.sessions.clearFailures(key);
    },
    async refused() {
      token = null;
      if (fresh) {
        // A token issued for this call and refused at once: the next one would likely be refused too.
        await deps.sessions.noteFailure(key, failures);
        failures += 1;
      } else {
        await deps.sessions.forget(key);
      }
      fresh = false;
      if (retried) return false;
      retried = true;
      return true;
    },
  };
}

/** A signer: nothing to obtain, a fresh signature on every request. */
function signer(sign: (request: SignableRequest) => Promise<string[]>, deps: AuthorizerDeps): RequestAuthorizer {
  return {
    async authorize(request) {
      deps.secrets.push(...(await sign(request)).filter((value) => value.length >= 4));
    },
    async absorb() {},
    // A refused signature is the credential's: signing again would only repeat it.
    async refused() {
      return false;
    },
  };
}

/** The authorizer of one call's protocol credential. */
export function createAuthorizer(credential: ProtocolCredential, deps: AuthorizerDeps): RequestAuthorizer {
  switch (credential.kind) {
    case 'oauth2_client_credentials':
      return oauthClientCredentials(credential, deps);
    case 'login':
      return loginAuthorizer(credential, deps);
    case 'cookie':
      return cookieAuthorizer(credential, deps);
    case 'hmac':
      return signer((request) => signTemplate(credential, request, deps.now()), deps);
    case 'aws_sigv4':
      return signer((request) => signSigV4(credential, request, deps.now()), deps);
  }
}

/** The headers a protocol credential sets, which no argument or fixed value may set (lower case). */
export function protocolHeaders(credential: ProtocolCredential): string[] {
  switch (credential.kind) {
    case 'oauth2_client_credentials':
      return ['authorization'];
    case 'login':
      return credential.session.from === 'cookie' ? [] : [credential.apply.header.toLowerCase()];
    case 'cookie':
      return [];
    case 'hmac':
      return [credential.header, credential.timestamp?.header, credential.nonce?.header, credential.keyId?.header]
        .filter((name): name is string => !!name)
        .map((name) => name.toLowerCase());
    case 'aws_sigv4':
      return ['authorization', 'x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256'];
  }
}
