import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { createCredentialRequestStore } from '../../apivault/credential-requests.js';
import { DeviceCredentialInput, SECRET_REF } from '../../apivault/device/device-model.js';
import { createDeviceStore } from '../../apivault/device/device-store.js';
import { sameHost } from '../../apivault/key-host.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { recordWithChange } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import { readCredentialRequest, routeInputWithReference } from './api-credential-requests.js';
import { dispatchManagement } from './api-vault-manage-tools.js';
import { ShownBaseUrl } from './api-vault-schemas.js';
import { HOST_CHANGED, refuse } from './rest-api-vault.js';
import { type ApiContext, type ApiEnv, apiError, parseBody } from './rest-helpers.js';

/**
 * The owner's side of a credential request (ADR 0048), used by the console page the requester's
 * `url` opens. Reading needs the management API's own `mcp:manage`; fulfilling and declining need
 * a person (`person_only` otherwise), on a client other than the one that asked
 * (`separation_of_duties`). Fulfilling passes the credential, in process, to the route that already
 * seals an environment's credential (`PUT /connections/{id}/environments/{envId}/credential`) or,
 * for a collection routed to a device, to the route that sets its AK Vault references
 * (`PUT /connections/{id}/route`), so every check, rebuild, quarantine and audit record of those
 * routes applies unchanged; the request closes only when that route succeeded. The body is never
 * logged, stored here or answered.
 */

export const CredentialRequestFulfillBody = z
  .object({
    credential: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('A credential as `PUT .../environments/{envId}/credential` takes it; sealed, never returned'),
    baseUrl: ShownBaseUrl,
    vaultReference: z
      .object({
        secretRef: z.string().regex(SECRET_REF).describe('The AK Vault reference (`akvault://NAME`), never a value'),
        credential: DeviceCredentialInput.extend({ type: z.enum(['bearer', 'basic', 'api_key']) }),
      })
      .strict()
      .optional()
      .describe('For a collection routed to a device: the reference the device resolves for this environment'),
  })
  .strict()
  .meta({ id: 'CredentialRequestFulfillRequest' });

const FULFILL = 'gateway.api_vault.credential_request.fulfill';
const DECLINE = 'gateway.api_vault.credential_request.decline';

/** The checks both decisions share: a person, the request open, and not the requesting client. */
async function decidable(c: ApiContext, action: string) {
  const { gateway, principal } = c.var;
  const id = c.req.param('id') ?? '';
  if (!canDecideApprovals(principal)) {
    return refuse(
      c,
      action,
      { status: 403, error: 'person_only', message: 'Only a person signed in directly answers a credential request' },
      id,
    );
  }
  const store = createCredentialRequestStore(gateway.db, gateway.now);
  const request = await store.get(principal.subject, id);
  if (!request)
    return refuse(c, action, { status: 404, error: 'not_found', message: 'No such credential request' }, id);
  if (request.status !== 'pending') {
    return refuse(
      c,
      action,
      {
        status: 409,
        error: request.status === 'expired' ? 'request_expired' : 'request_closed',
        message:
          request.status === 'expired'
            ? 'This credential request expired; the agent can ask again'
            : 'This credential request was already answered',
      },
      id,
    );
  }
  if (request.clientId === principal.clientId) {
    return refuse(
      c,
      action,
      {
        status: 403,
        error: 'separation_of_duties',
        message: 'The client that asked for a credential cannot answer its own request',
      },
      id,
    );
  }
  return { request, store };
}

export function registerCredentialRequestRoutes(api: Hono<ApiEnv>): void {
  api.get('/api-credential-requests/:id', async (c) => {
    const read = await readCredentialRequest(c.var.gateway, c.var.principal.subject, c.req.param('id'));
    if (!read.ok) return apiError(c, read.status, read.error, read.message);
    return c.json({ request: read.request });
  });

  api.post('/api-credential-requests/:id/fulfill', async (c) => {
    const checked = await decidable(c, FULFILL);
    if (checked instanceof Response) return checked;
    const { request, store } = checked;
    const { gateway, principal } = c.var;
    const body = await parseBody(c, CredentialRequestFulfillBody);
    if (!body.ok) return refuse(c, FULFILL, body, request.id);
    const { credential, vaultReference, baseUrl } = body.data;
    if ((credential === undefined) === (vaultReference === undefined)) {
      return refuse(
        c,
        FULFILL,
        { status: 400, error: 'invalid_request', message: 'Send exactly one of credential and vaultReference' },
        request.id,
      );
    }
    const owner = principal.subject;
    const path = `/connections/${encodeURIComponent(request.connectionId)}`;
    const route = gateway.config.apiVaultDeviceEnabled
      ? await createDeviceStore(gateway.db).getRoute(owner, request.connectionId)
      : null;
    // A device-routed collection never sends a sealed credential: typing one would upload a
    // secret the device route exists to keep off the gateway, and it would never be used.
    if (credential !== undefined && route) {
      return refuse(
        c,
        FULFILL,
        {
          status: 409,
          error: 'device_route',
          message: 'This collection runs on your device: name an AK Vault secret (vaultReference) instead of typing it',
        },
        request.id,
      );
    }
    if (vaultReference !== undefined && !route) {
      return refuse(
        c,
        FULFILL,
        {
          status: 409,
          error: 'not_device_route',
          message:
            'An AK Vault reference needs the collection routed to one of your devices; type the credential instead, or set the device route first',
        },
        request.id,
      );
    }
    let routeInput: Exclude<ReturnType<typeof routeInputWithReference>, { stale: string[] }> | null = null;
    if (route && vaultReference) {
      const environments = await createApiVaultStore(gateway.db, gateway.now).listEnvironments(
        owner,
        request.connectionId,
      );
      const target = environments.find((environment) => environment.id === request.environmentId);
      if (baseUrl !== undefined && target && !sameHost(baseUrl, target.baseUrl)) {
        return refuse(c, FULFILL, HOST_CHANGED, request.id);
      }
      const built = routeInputWithReference(route, environments, request.environmentId, vaultReference, baseUrl);
      if ('stale' in built) {
        return refuse(
          c,
          FULFILL,
          {
            status: 409,
            error: 'device_route_stale',
            message: `The device route of environment ${built.stale.map((name) => `"${name}"`).join(', ')} no longer fits it; set the route again on the collection page first`,
          },
          request.id,
        );
      }
      routeInput = built;
    }
    // Claim the request before writing, so a decline, a second answer or the expiry cannot close it
    // while the credential is being set; a refusal gives it back.
    if (!(await store.claim(owner, request.id))) {
      return refuse(
        c,
        FULFILL,
        { status: 409, error: 'request_closed', message: 'This credential request was answered or expired meanwhile' },
        request.id,
      );
    }
    let answer: { status: number; body: unknown };
    try {
      answer = routeInput
        ? await dispatchManagement(gateway, principal, { method: 'PUT', path: `${path}/route`, body: routeInput })
        : await dispatchManagement(gateway, principal, {
            method: 'PUT',
            path: `${path}/environments/${encodeURIComponent(request.environmentId)}/credential`,
            body: { credential, ...(baseUrl === undefined ? {} : { baseUrl }) },
          });
    } catch (error) {
      await store.release(owner, request.id);
      throw error;
    }
    if (answer.status >= 400) {
      // The route refused and audited it; the request is open again so the owner can correct and retry.
      await store.release(owner, request.id);
      return c.json(answer.body as Record<string, unknown>, answer.status as ContentfulStatusCode);
    }
    const fulfillment = routeInput ? 'vault_reference' : 'sealed';
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [store.complete(owner, request.id, fulfillment)],
      event: {
        action: FULFILL,
        outcome: 'success',
        target: request.connectionId,
        detail: { requestId: request.id, environment: request.environmentId, fulfillment },
      },
      guard: {
        sql: "EXISTS (SELECT 1 FROM api_credential_requests WHERE owner = ? AND id = ? AND status = 'fulfilled')",
        params: [owner, request.id],
      },
      applied: (batch) => store.decided(batch[0]),
    });
    const read = await readCredentialRequest(gateway, owner, request.id);
    if (!read.ok) return apiError(c, read.status, read.error, read.message);
    return c.json({ request: read.request });
  });

  api.post('/api-credential-requests/:id/decline', async (c) => {
    const checked = await decidable(c, DECLINE);
    if (checked instanceof Response) return checked;
    const { request, store } = checked;
    const { gateway, principal } = c.var;
    const owner = principal.subject;
    const [result] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [store.decide(owner, request.id, 'declined', null)],
      event: {
        action: DECLINE,
        outcome: 'success',
        target: request.connectionId,
        detail: { requestId: request.id, environment: request.environmentId },
      },
      guard: {
        sql: "EXISTS (SELECT 1 FROM api_credential_requests WHERE owner = ? AND id = ? AND status = 'declined')",
        params: [owner, request.id],
      },
      applied: (batch) => store.decided(batch[0]),
    });
    if (!store.decided(result)) {
      return apiError(c, 409, 'request_closed', 'This credential request was already answered or expired');
    }
    const read = await readCredentialRequest(gateway, owner, request.id);
    if (!read.ok) return apiError(c, read.status, read.error, read.message);
    return c.json({ request: read.request });
  });
}
