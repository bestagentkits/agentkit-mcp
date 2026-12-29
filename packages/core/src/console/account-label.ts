import * as z from 'zod/v4';
import type { Principal } from '../auth/principal.js';
import { SCOPES } from '../auth/scopes.js';
import { createTokenExchanger } from '../auth/token-exchange.js';
import type { GatewayConfig } from '../config.js';
import { createApiClient } from '../modules/first-party-api/api-client.js';

const profile = z.object({
  account: z.object({
    id: z.string(),
    name: z.string().nullish(),
    email: z.string().nullish(),
  }),
});

/** Display only. A failed profile request must never block sign-in or change the tenant. */
export async function accountLabel(config: GatewayConfig, principal: Principal, subjectToken: string, request = fetch) {
  const audience = config.accountApiAudience;
  if (!audience || !config.gatewayClient || !principal.scopes.includes(SCOPES.accountRead)) return;
  const signal = AbortSignal.timeout(3500);
  const bounded: typeof fetch = (input, init) => request(input, { ...init, signal });
  try {
    const exchanger = createTokenExchanger(config, { fetch: bounded });
    const delegated = await exchanger.exchange({ principal, subjectToken, audience, scopes: [SCOPES.accountRead] });
    if (!delegated.scopes.includes(SCOPES.accountRead)) return;
    const api = createApiClient({ label: 'Account API', baseUrl: config.accountApiUrl, fetch: bounded });
    const answer = await api.call(
      { method: 'GET', path: '' },
      { token: delegated.accessToken, secrets: [subjectToken, delegated.accessToken] },
    );
    const { account } = profile.parse(answer.body);
    if (account.id !== principal.subject) return;
    return [account.name, account.email]
      .map((s) => s?.trim())
      .find((s) => s && s.length <= 254 && !/[\p{Cc}\p{Cf}]/u.test(s) && s !== principal.subject);
  } catch {
    return;
  }
}
