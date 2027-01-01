import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SwarmRuntime } from '@agentkit-mcp/swarm';
import { describe, expect, it } from 'vitest';
import type * as z from 'zod/v4';
import { toB64url as b64url } from '../src/apivault/device/device-crypto.js';
import type { ArtifactView, TransferTarget } from '../src/artifacts/artifact-service.js';
import type { deliveryView, subscriptionView } from '../src/events/subscription-store.js';
import type {
  DelegationView,
  delegationView,
  MemberView,
  memberView,
  ShareView,
  shareView,
  WorkspaceView,
  workspaceView,
} from '../src/modules/gateway/api-sharing-schemas.js';
import type { SyncProposalView, SyncSourceView } from '../src/modules/gateway/api-sync-schemas.js';
import type { proposalView } from '../src/modules/gateway/api-sync-service.js';
import type { EnvironmentView, OperationView } from '../src/modules/gateway/api-vault-schemas.js';
import type { connectionHealth } from '../src/modules/gateway/connection-health.js';
import { createGatewayModule } from '../src/modules/gateway/index.js';
import type { connectionImpact } from '../src/modules/gateway/monitoring-view.js';
import type { sourceView } from '../src/modules/gateway/rest-api-sync.js';
import type { environmentView, operationView } from '../src/modules/gateway/rest-api-vault.js';
import type { catalogItemView } from '../src/modules/gateway/rest-catalog-items.js';
import type {
  clientView,
  grantView,
  issuerView,
  linkView,
  orgView,
  policyView,
} from '../src/modules/gateway/rest-ema.js';
import type { jobView } from '../src/modules/gateway/rest-jobs.js';
import { SUBSCRIPTION_ERRORS } from '../src/modules/gateway/subscription-surface.js';
import type { approvalView, connectionView, toolDetail } from '../src/modules/gateway/views.js';
import { sshModule } from '../src/modules/ssh/index.js';
import { createSwarmModule } from '../src/modules/swarm/index.js';
import { buildOpenApiDocument, documentedOperations } from '../src/openapi/document.js';
import type * as S from '../src/openapi/schemas.js';
import { API_ERROR_CODES } from '../src/openapi/schemas.js';
import { toYaml } from '../src/openapi/yaml.js';
import type { InstallationView } from '../src/skills/skill-library.js';
import { openNodeSqlite } from '../src/store/node-sqlite.js';
import type { DeviceGrant, DeviceStatus, SubmissionResult } from '../src/subscriptions/device-grants.js';
import { KEYRING, SUBSCRIPTIONS_ON } from './gateway/gateway-harness.js';
import { createTestApp } from './helpers.js';
import { SWARM_ON } from './swarm/swarm-harness.js';

const DOC_PATH = fileURLToPath(new URL('../../../docs/openapi.yaml', import.meta.url));
const AUTH_CONTRACT = fileURLToPath(new URL('../../../docs/auth-contract.md', import.meta.url));
const GATEWAY_SRC = fileURLToPath(new URL('../src/modules/gateway/', import.meta.url));

/** Compile-time drift check: a view and its documented schema have exactly the same fields. */
type SameKeys<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [never, never] ? true : false;
type Assignable<A, B> = A extends B ? true : false;
const viewChecks: [
  SameKeys<ReturnType<typeof connectionView>, z.infer<typeof S.ConnectionView>>,
  Assignable<ReturnType<typeof connectionView>, z.infer<typeof S.ConnectionView>>,
  SameKeys<Awaited<ReturnType<typeof connectionHealth>>, z.infer<typeof S.ConnectionHealth>>,
  Assignable<Awaited<ReturnType<typeof connectionHealth>>, z.infer<typeof S.ConnectionHealth>>,
  SameKeys<Awaited<ReturnType<typeof connectionImpact>>, z.infer<typeof S.ConnectionImpact>>,
  Assignable<Awaited<ReturnType<typeof connectionImpact>>, z.infer<typeof S.ConnectionImpact>>,
  SameKeys<ReturnType<typeof toolDetail>, z.infer<typeof S.ToolDetail>>,
  Assignable<ReturnType<typeof toolDetail>, z.infer<typeof S.ToolDetail>>,
  SameKeys<ReturnType<typeof approvalView>, z.infer<typeof S.ApprovalView>>,
  Assignable<ReturnType<typeof approvalView>, z.infer<typeof S.ApprovalView>>,
  SameKeys<ReturnType<typeof catalogItemView>, z.infer<typeof S.CatalogItemView>>,
  Assignable<ReturnType<typeof catalogItemView>, z.infer<typeof S.CatalogItemView>>,
  SameKeys<ReturnType<typeof jobView>, z.infer<typeof S.JobView>>,
  Assignable<ReturnType<typeof jobView>, z.infer<typeof S.JobView>>,
  SameKeys<ReturnType<typeof orgView>, z.infer<typeof S.EmaOrgView>>,
  SameKeys<ReturnType<typeof issuerView>, z.infer<typeof S.EmaIssuerView>>,
  Assignable<ReturnType<typeof issuerView>, z.infer<typeof S.EmaIssuerView>>,
  SameKeys<ReturnType<typeof clientView>, z.infer<typeof S.EmaClientView>>,
  SameKeys<ReturnType<typeof policyView>, z.infer<typeof S.EmaPolicyView>>,
  Assignable<ReturnType<typeof policyView>, z.infer<typeof S.EmaPolicyView>>,
  SameKeys<ReturnType<typeof linkView>, z.infer<typeof S.EmaLinkView>>,
  Assignable<ReturnType<typeof linkView>, z.infer<typeof S.EmaLinkView>>,
  SameKeys<ReturnType<typeof grantView>, z.infer<typeof S.EmaGrantView>>,
  Assignable<ReturnType<typeof grantView>, z.infer<typeof S.EmaGrantView>>,
  SameKeys<ReturnType<typeof subscriptionView>, z.infer<typeof S.EventSubscriptionView>>,
  Assignable<ReturnType<typeof subscriptionView>, z.infer<typeof S.EventSubscriptionView>>,
  SameKeys<ReturnType<typeof deliveryView>, z.infer<typeof S.EventDeliveryView>>,
  Assignable<ReturnType<typeof deliveryView>, z.infer<typeof S.EventDeliveryView>>,
  SameKeys<ArtifactView, z.infer<typeof S.ArtifactView>>,
  Assignable<ArtifactView, z.infer<typeof S.ArtifactView>>,
  SameKeys<TransferTarget, z.infer<typeof S.TransferTarget>>,
  Assignable<TransferTarget, z.infer<typeof S.TransferTarget>>,
  SameKeys<InstallationView, z.infer<typeof S.SkillInstallationView>>,
  Assignable<InstallationView, z.infer<typeof S.SkillInstallationView>>,
  SameKeys<DeviceGrant, z.infer<typeof S.DeviceGrantView>>,
  Assignable<DeviceGrant, z.infer<typeof S.DeviceGrantView>>,
  SameKeys<DeviceStatus, z.infer<typeof S.DeviceStatusView>>,
  Assignable<DeviceStatus, z.infer<typeof S.DeviceStatusView>>,
  SameKeys<SubmissionResult, z.infer<typeof S.DeviceSubmissionResult>>,
  Assignable<SubmissionResult, z.infer<typeof S.DeviceSubmissionResult>>,
  SameKeys<ReturnType<typeof operationView>, z.infer<typeof OperationView>>,
  Assignable<ReturnType<typeof operationView>, z.infer<typeof OperationView>>,
  SameKeys<ReturnType<typeof environmentView>, z.infer<typeof EnvironmentView>>,
  Assignable<ReturnType<typeof environmentView>, z.infer<typeof EnvironmentView>>,
  SameKeys<ReturnType<typeof workspaceView>, z.infer<typeof WorkspaceView>>,
  Assignable<ReturnType<typeof workspaceView>, z.infer<typeof WorkspaceView>>,
  SameKeys<ReturnType<typeof memberView>, z.infer<typeof MemberView>>,
  Assignable<ReturnType<typeof memberView>, z.infer<typeof MemberView>>,
  SameKeys<ReturnType<typeof shareView>, z.infer<typeof ShareView>>,
  Assignable<ReturnType<typeof shareView>, z.infer<typeof ShareView>>,
  SameKeys<ReturnType<typeof delegationView>, z.infer<typeof DelegationView>>,
  Assignable<ReturnType<typeof delegationView>, z.infer<typeof DelegationView>>,
  SameKeys<ReturnType<typeof sourceView>, z.infer<typeof SyncSourceView>>,
  Assignable<ReturnType<typeof sourceView>, z.infer<typeof SyncSourceView>>,
  SameKeys<ReturnType<typeof proposalView>, z.infer<typeof SyncProposalView>>,
] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
];

/** The device route needs a grant key seed; a fresh synthetic one per run. */
const DEVICE_ON = () => ({
  API_VAULT_DEVICE_ENABLED: 'true',
  API_VAULT_DEVICE_GRANT_KEY: b64url(crypto.getRandomValues(new Uint8Array(32))),
});

const TRIGGERS_ON = { SWARM_GITHUB_TRIGGERS_ENABLED: 'true', SWARM_GITHUB_WEBHOOK_SECRET: 'w'.repeat(32) };

describe('OpenAPI contract', () => {
  const yaml = toYaml(buildOpenApiDocument());

  it('matches the committed docs/openapi.yaml (run `pnpm openapi` after changing the API)', () => {
    if (process.env.OPENAPI_WRITE === '1') writeFileSync(DOC_PATH, yaml);
    const committed = readFileSync(DOC_PATH, 'utf8');
    expect(committed === yaml, 'docs/openapi.yaml is stale: run `pnpm openapi` and commit the result').toBe(true);
    expect(viewChecks.every(Boolean)).toBe(true);
  });

  it('is deterministic', () => {
    expect(toYaml(buildOpenApiDocument())).toBe(yaml);
  });

  const mountedRoutes = async (env: Record<string, string>) => {
    const built = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, ...env },
      {
        db: openNodeSqlite(),
        modules: [sshModule, createSwarmModule({ runtime: {} as SwarmRuntime }), createGatewayModule()],
      },
    );
    return new Set(
      built.app.routes
        .filter((route) => route.method !== 'ALL' && route.path.startsWith('/api/v1/'))
        .map((route) => `${route.method} ${route.path.slice('/api/v1'.length).replace(/:(\w+)/g, '{$1}')}`),
    );
  };

  it('documents exactly the routes the gateway mounts under /api/v1 with every optional mode on', async () => {
    const mounted = await mountedRoutes({
      EMA_ENABLED: 'true',
      EMA_ADMIN_SUBJECTS: 'admin-1',
      MCP_EVENTS_ENABLED: 'true',
      OBSERVABILITY_ENABLED: 'true',
      DECISION_RERANK_ENABLED: 'true',
      GATEWAY_WORKFLOWS_ENABLED: 'true',
      GATEWAY_FUNCTIONS_ENABLED: 'true',
      GATEWAY_MONITORING_ENABLED: 'true',
      GATEWAY_RESPONSE_CACHE_ENABLED: 'true',
      API_VAULT_ENABLED: 'true',
      API_VAULT_SHARING_ENABLED: 'true',
      API_VAULT_PROTOCOLS: 'oauth,login,cookies,hmac,graphql,webhooks',
      API_VAULT_SYNC_ENABLED: 'true',
      ...DEVICE_ON(),
      ...SUBSCRIPTIONS_ON,
      ...SWARM_ON,
      MODULES: 'gateway,ssh',
      AUTH_MODE: 'required',
      SWARM_GITHUB_ENABLED: 'true',
      SWARM_PREVIEW_DOMAIN: 'previews.example',
      ...TRIGGERS_ON,
    });
    expect([...mounted].sort()).toEqual([...new Set(documentedOperations())].sort());
  });

  it('mounts no workflow route with GATEWAY_WORKFLOWS_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' });
    const workflows = documentedOperations().filter((op) => / \/workflows(\/|$)/.test(op));
    expect(workflows.length).toBe(9);
    expect(workflows.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no function route with GATEWAY_FUNCTIONS_ENABLED off', async () => {
    const mounted = await mountedRoutes({ GATEWAY_WORKFLOWS_ENABLED: 'true', API_VAULT_ENABLED: 'true' });
    const functions = documentedOperations().filter((op) => / \/functions(\/|$)/.test(op));
    expect(functions.length).toBe(14);
    expect(functions.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no connection monitoring route with GATEWAY_MONITORING_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' });
    expect(documentedOperations()).toContain('GET /connections/{id}/impact');
    expect(mounted.has('GET /connections/{id}/impact')).toBe(false);
  });

  it('mounts no response cache route with GATEWAY_RESPONSE_CACHE_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' });
    const cache = documentedOperations().filter((op) => / \/cache$|\/cache$/.test(op));
    expect(cache.sort()).toEqual([
      'DELETE /cache',
      'DELETE /connections/{id}/tools/{name}/cache',
      'GET /cache',
      'GET /connections/{id}/tools/{name}/cache',
      'PUT /connections/{id}/tools/{name}/cache',
    ]);
    expect(cache.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no API Vault route with API_VAULT_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' });
    const vault = documentedOperations().filter((op) =>
      /\/connections\/(\{id\}\/(operations|environments|export|import|versions)|rest-import)/.test(op),
    );
    expect(vault.length).toBe(22);
    expect(vault.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no workspace sharing route with API_VAULT_SHARING_ENABLED off', async () => {
    const mounted = await mountedRoutes({ API_VAULT_ENABLED: 'true' });
    const sharing = documentedOperations().filter((op) => / \/api-workspaces(\/|$)/.test(op));
    expect(sharing.length).toBe(26);
    expect(sharing.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no API Vault sync route with API_VAULT_SYNC_ENABLED off', async () => {
    const mounted = await mountedRoutes({ API_VAULT_ENABLED: 'true', GATEWAY_MONITORING_ENABLED: 'true' });
    const sync = documentedOperations().filter((op) => /\/connections\/\{id\}\/sync\//.test(op));
    expect(sync.length).toBe(11);
    expect(sync.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no API Vault device route with API_VAULT_DEVICE_ENABLED off', async () => {
    const mounted = await mountedRoutes({ API_VAULT_ENABLED: 'true', API_VAULT_SHARING_ENABLED: 'true' });
    const device = documentedOperations().filter((op) =>
      / \/(api-devices|api-vault-device)(\/|$)|\/connections\/\{id\}\/route$/.test(op),
    );
    expect(device.length).toBe(15);
    expect(device.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no subscription device route with SUBSCRIPTIONS_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' });
    const devices = documentedOperations().filter((op) => op.includes(' /subscriptions/devices/'));
    expect(devices.length).toBe(10);
    expect(devices.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no rerank provider route with DECISION_RERANK_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' });
    const provider = documentedOperations().filter((op) => op.endsWith(' /decisions/provider'));
    expect(provider.sort()).toEqual([
      'DELETE /decisions/provider',
      'GET /decisions/provider',
      'PUT /decisions/provider',
    ]);
    expect(provider.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no observability route with OBSERVABILITY_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', EMA_ENABLED: 'true', EMA_ADMIN_SUBJECTS: 'a' });
    const observability = documentedOperations().filter((op) => op.includes(' /observability/'));
    expect(observability.length).toBe(37);
    expect(observability.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no subscription route with SUBSCRIPTIONS_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' });
    const subscriptions = documentedOperations().filter(
      (op) => / \/subscriptions(\/|$)/.test(op) && !op.includes(' /subscriptions/devices/'),
    );
    // The six tools' REST twins and the follow route, the scheduling twin, plus the owner's
    // twenty-two decision routes (two of them the scheduling policy, six the quota history) and
    // the five gateway-source routes.
    expect(subscriptions.length).toBe(35);
    expect(subscriptions.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no Swarm route with SWARM_ENABLED off', async () => {
    const mounted = await mountedRoutes({ MCP_EVENTS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' });
    const swarm = documentedOperations().filter((op) => op.includes(' /swarm/'));
    expect(swarm.length).toBe(38);
    expect(swarm.filter((op) => mounted.has(op))).toEqual([]);
  });

  it('mounts no GitHub route with SWARM_GITHUB_ENABLED off', async () => {
    const mounted = await mountedRoutes(SWARM_ON);
    expect([...mounted].filter((op) => op.includes(' /swarm/')).length).toBe(27);
    expect([...mounted].filter((op) => op.includes('github'))).toEqual([]);
  });

  it('mounts the trigger routes only with SWARM_GITHUB_TRIGGERS_ENABLED', async () => {
    const github = { ...SWARM_ON, SWARM_GITHUB_ENABLED: 'true' };
    const triggers = (mounted: Set<string>) => [...mounted].filter((op) => op.includes('/swarm/triggers'));
    expect(triggers(await mountedRoutes(github))).toEqual([]);
    const on = await mountedRoutes({
      ...github,
      SWARM_GITHUB_TRIGGERS_ENABLED: 'true',
      SWARM_GITHUB_WEBHOOK_SECRET: 'w'.repeat(32),
    });
    expect(triggers(on).sort()).toEqual(triggers(new Set(documentedOperations())).sort());
    expect(triggers(on)).toHaveLength(5);
  });

  it('mounts no live output route with SWARM_LIVE_OUTPUT_ENABLED off', async () => {
    const mounted = await mountedRoutes({ ...SWARM_ON, SWARM_LIVE_OUTPUT_ENABLED: 'false' });
    expect([...mounted].filter((op) => op.endsWith('/output'))).toEqual([]);
    expect([...mounted].filter((op) => op.includes(' /swarm/')).length).toBe(26);
  });

  it('mounts no transcript route with SWARM_TRANSCRIPT_ENABLED off', async () => {
    const transcript = (mounted: Set<string>) =>
      [...mounted].filter((op) => op.endsWith('/transcript') && op.includes(' /swarm/'));
    expect(transcript(await mountedRoutes(SWARM_ON))).toHaveLength(1);
    expect(transcript(await mountedRoutes({ ...SWARM_ON, SWARM_TRANSCRIPT_ENABLED: 'false' }))).toEqual([]);
  });

  it('mounts the preview route only with SWARM_PREVIEW_DOMAIN', async () => {
    const preview = (mounted: Set<string>) =>
      [...mounted].filter((op) => op.includes(' /swarm/') && op.endsWith('/preview'));
    expect(preview(await mountedRoutes(SWARM_ON))).toEqual([]);
    expect(preview(await mountedRoutes({ ...SWARM_ON, SWARM_PREVIEW_DOMAIN: 'previews.example' }))).toHaveLength(1);
  });

  it('lists every refusal of the subscription surfaces in the ErrorCode enum', () => {
    const codes = Object.keys(SUBSCRIPTION_ERRORS);
    expect(codes.filter((code) => !API_ERROR_CODES.includes(code))).toEqual([]);
  });

  it('mounts no enterprise route with Enterprise-Managed Authorization off', async () => {
    // MCP Events and observability stay on, so the enterprise routes are the only difference.
    const mounted = await mountedRoutes({
      MCP_EVENTS_ENABLED: 'true',
      OBSERVABILITY_ENABLED: 'true',
      DECISION_RERANK_ENABLED: 'true',
      GATEWAY_WORKFLOWS_ENABLED: 'true',
      GATEWAY_FUNCTIONS_ENABLED: 'true',
      GATEWAY_MONITORING_ENABLED: 'true',
      GATEWAY_RESPONSE_CACHE_ENABLED: 'true',
      API_VAULT_ENABLED: 'true',
      API_VAULT_SHARING_ENABLED: 'true',
      API_VAULT_PROTOCOLS: 'webhooks',
      API_VAULT_SYNC_ENABLED: 'true',
      ...DEVICE_ON(),
      ...SUBSCRIPTIONS_ON,
      ...SWARM_ON,
      MODULES: 'gateway,ssh',
      AUTH_MODE: 'required',
      SWARM_PREVIEW_DOMAIN: 'previews.example',
      SWARM_GITHUB_ENABLED: 'true',
      ...TRIGGERS_ON,
    });
    const enterprise = documentedOperations().filter((op) => op.includes(' /ema/'));
    expect(enterprise.length).toBeGreaterThan(10);
    expect(enterprise.filter((op) => mounted.has(op))).toEqual([]);
    expect([...mounted].sort()).toEqual(
      documentedOperations()
        .filter((op) => !op.includes(' /ema/'))
        .sort(),
    );
  });

  it('declares bearer auth with mcp:manage (observability:read for diagnostics) on every gated operation and none on public ones', () => {
    const doc = buildOpenApiDocument();
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item) as [string, Record<string, unknown>][]) {
        const tags = op.tags as string[];
        if (
          tags.includes('oauth-public') ||
          tags.includes('capabilities') ||
          tags.includes('ema-public') ||
          tags.includes('artifact-transfers') ||
          tags.includes('api-vault-webhooks')
        ) {
          expect(op.security, `${method} ${path}`).toEqual([]);
          continue;
        }
        if (tags.includes('ssh')) {
          const scopes = path.endsWith('/decide')
            ? ['ssh:approve']
            : path.endsWith('/files')
              ? ['ssh:files:write']
              : path.endsWith('/{artifactId}')
                ? ['ssh:files:read', 'ssh:files:export']
                : path.endsWith('/preapprovals')
                  ? ['ssh:manage', 'ssh:approve']
                  : ['ssh:manage'];
          expect(op.security).toEqual(path.includes('/runner/') ? [{ sshProof: [] }] : [{ bearerAuth: scopes }]);
          continue;
        }
        // The subscription routes name their own scopes; the access service checks them and the
        // owner's grant per call, and asking the owner for access is not a management change.
        if (tags.includes('subscriptions')) {
          const scopes = op['x-required-scopes'] as string[];
          expect(Array.isArray(scopes), `${method} ${path}`).toBe(true);
          expect(op.security, `${method} ${path}`).toEqual([{ bearerAuth: scopes }]);
          expect(op['x-forbidden-scopes'], `${method} ${path}`).toBeUndefined();
          if (method !== 'get') expect(op['x-rate-limit-buckets'], `${method} ${path}`).toEqual(['api_mutation']);
          continue;
        }
        // A device's own calls take a person's token with subscriptions:report; the decision
        // surface's take subscriptions:manage and forbid every quota scope, the device's scope and
        // mcp:invoke.
        if (tags.includes('subscription-devices')) {
          const decider = path.includes('/pairings') && !(method === 'post' && path.endsWith('/pairings'));
          expect(op.security, `${method} ${path}`).toEqual([
            { bearerAuth: [decider ? 'subscriptions:manage' : 'subscriptions:report'] },
          ]);
          expect(op['x-forbidden-scopes'], `${method} ${path}`).toEqual(
            decider
              ? [
                  'subscriptions:read',
                  'subscriptions:refresh',
                  'subscriptions:diagnose',
                  'subscriptions:report',
                  'subscriptions:schedule',
                  'mcp:invoke',
                ]
              : undefined,
          );
          continue;
        }
        // The owner's decision surface takes subscriptions:manage and forbids the same scopes as
        // the pairing decisions; its changes count against api_mutation.
        if (tags.includes('subscription-owner')) {
          expect(op.security, `${method} ${path}`).toEqual([{ bearerAuth: ['subscriptions:manage'] }]);
          expect(op['x-forbidden-scopes'], `${method} ${path}`).toEqual([
            'subscriptions:read',
            'subscriptions:refresh',
            'subscriptions:diagnose',
            'subscriptions:report',
            'subscriptions:schedule',
            'mcp:invoke',
          ]);
          if (method !== 'get') expect(op['x-rate-limit-buckets'], `${method} ${path}`).toEqual(['api_mutation']);
          continue;
        }
        // An agent's Swarm calls take one Swarm scope; what the owner decides takes swarm:manage on a
        // token that runs nothing. Stopping is never rate limited.
        if (tags.includes('swarm') || tags.includes('swarm-owner')) {
          if (path === '/swarm/channels') {
            const read = ['swarm:read', 'swarm:manage'];
            const write = ['swarm:run', 'swarm:manage'];
            expect(op['x-action-scopes']).toEqual({ create: write, link: write, send: write, read, wait: read });
            expect(op.security).toEqual([
              { bearerAuth: ['swarm:run'] },
              { bearerAuth: ['swarm:manage'] },
              { bearerAuth: ['swarm:read'] },
            ]);
            expect(op['x-rate-limit-buckets']).toEqual(['tool_call', 'api_mutation']);
            continue;
          }
          const decides = tags.includes('swarm-owner');
          // Limit changes and repository lookup take the account page token, which the console never holds.
          const account = (path === '/swarm/limits' && method === 'put') || path === '/swarm/limits/resolve';
          expect(op['x-required-scopes'], `${method} ${path}`).toEqual([
            account ? 'mcp:manage' : decides ? 'swarm:manage' : expect.stringMatching(/^swarm:(read|run)$/),
          ]);
          expect(op['x-forbidden-scopes'], `${method} ${path}`).toEqual(
            account ? ['swarm:run', 'swarm:manage', 'mcp:invoke'] : decides ? ['swarm:run', 'mcp:invoke'] : undefined,
          );
          if (/\/(stop|revoke)$/.test(path)) expect(op['x-rate-limit-buckets']).toBeUndefined();
          if (path === '/swarm/limits/resolve') expect(op['x-rate-limit-buckets']).toEqual(['swarm_repository_lookup']);
          continue;
        }
        // The diagnostics routes have their own read-only gate and change nothing; exporting and
        // sharing them is a management change that needs both scopes.
        // The tenant and operator views each have their own scope, never observability:read.
        const required = tags.includes('observability')
          ? ['observability:read']
          : tags.includes('tenant-diagnostics')
            ? ['observability:tenant']
            : tags.includes('operator-diagnostics')
              ? ['observability:operator']
              : tags.includes('diagnostics-sharing')
                ? ['mcp:manage', 'observability:read']
                : tags.includes('api-vault-device')
                  ? ['api-vault:device']
                  : ['mcp:manage'];
        expect(op.security, `${method} ${path}`).toEqual([{ bearerAuth: required }]);
        expect(op['x-required-scopes'], `${method} ${path}`).toEqual(required);
        const shared = doc.components.responses as Record<string, { 'x-error-codes'?: string[] }>;
        const responses = Object.fromEntries(
          Object.entries(op.responses as Record<string, { $ref?: string; 'x-error-codes'?: string[] }>).map(
            ([status, response]) => [status, response.$ref ? shared[response.$ref.split('/').at(-1) ?? ''] : response],
          ),
        );
        if (tags.includes('api-vault-device')) {
          // Device runtime calls that carry a proof also refuse a missing, unknown, stale, invalid
          // or replayed one.
          expect(responses['401']?.['x-error-codes']).toContain('invalid_token');
          if (!path.endsWith('/keys')) expect(responses['401']?.['x-error-codes']).toContain('device_proof_invalid');
        } else expect(responses['401']?.['x-error-codes']).toEqual(['invalid_token']);
        expect(responses['403']?.['x-error-codes']).toContain('insufficient_scope');
        // The device runtime is the device's own channel, bounded by its proofs and caps rather
        // than the management mutation bucket.
        if (method !== 'get' && !tags.includes('api-vault-device')) {
          expect(op['x-forbidden-scopes']).toEqual(['mcp:invoke']);
          expect(responses['403']?.['x-error-codes']).toContain('separation_of_duties');
          expect(responses['429']?.['x-error-codes']).toContain('rate_limited');
        }
      }
    }
  });

  it('promises Retry-After on a Swarm 429 only for the rate limit', () => {
    type Refusal = { $ref?: string; headers?: Record<string, { description: string }>; 'x-error-codes'?: string[] };
    const paths = buildOpenApiDocument().paths as Record<
      string,
      Record<string, { responses: Record<string, Refusal> }>
    >;
    const mixed: string[] = [];
    for (const [path, item] of Object.entries(paths).filter(([path]) => path.startsWith('/swarm/'))) {
      for (const [method, { responses }] of Object.entries(item)) {
        const refusal = responses['429'];
        // The shared response is the rate limit alone.
        if (!refusal || refusal.$ref) continue;
        // Reading output has no rate limit of the gateway: only the runtime refuses, without Retry-After.
        if (path.endsWith('/output')) {
          expect(refusal['x-error-codes']).toEqual(['limit_reached']);
          continue;
        }
        expect(refusal['x-error-codes'], path).toContain('rate_limited');
        expect(refusal.headers?.['Retry-After']?.description, path).toMatch(/only with `rate_limited`/);
        mixed.push(`${method} ${path}`);
      }
    }
    expect(mixed.sort()).toEqual([
      'post /swarm/channels',
      'post /swarm/limits/lower',
      'post /swarm/quotes',
      'post /swarm/runs',
      'post /swarm/runs/{runId}/commands',
      'post /swarm/runs/{runId}/preview',
      'post /swarm/triggers',
      'put /swarm/limits',
    ]);
  });

  it('says that lowering a limit takes at least one', () => {
    const schemas = buildOpenApiDocument().components.schemas as Record<string, { minProperties?: number }>;
    expect(schemas.SwarmLowerLimitsRequest?.minProperties).toBe(1);
  });

  it('lists every error code of docs/auth-contract.md in the ErrorCode enum', () => {
    const errors = readFileSync(AUTH_CONTRACT, 'utf8').split('\n## Errors\n')[1]?.split('\n## ')[0] ?? '';
    const rows = errors.split('\n').filter((line) => /^\|\s*\d{3}\s*\|/.test(line));
    const codes = rows.flatMap((row) => [...(row.split('|')[2] ?? '').matchAll(/`([a-z_]+)`/g)].map((m) => m[1]));
    expect(codes.length).toBeGreaterThan(20);
    expect(codes.filter((code) => !API_ERROR_CODES.includes(code as string))).toEqual([]);
  });

  it('lists every error code the management routes answer with', () => {
    const emitted = new Set<string>();
    for (const file of readdirSync(GATEWAY_SRC).filter((name) => name.startsWith('rest-'))) {
      const source = readFileSync(`${GATEWAY_SRC}${file}`, 'utf8');
      for (const match of source.matchAll(/apiError\(\s*c,\s*\d{3},\s*'([a-z_]+)'/g)) emitted.add(match[1] as string);
      for (const match of source.matchAll(/error: '([a-z_]+)'/g)) emitted.add(match[1] as string);
    }
    expect(emitted.size).toBeGreaterThan(10);
    expect([...emitted].filter((code) => !API_ERROR_CODES.includes(code))).toEqual([]);
  });

  it('keeps request bodies strict, so the CLI learns about refused unknown fields', () => {
    const schemas = buildOpenApiDocument().components.schemas as Record<string, { additionalProperties?: boolean }>;
    for (const name of [
      'NewConnectionRequest',
      'ConnectionPatchRequest',
      'ImportRequest',
      'PolicyRequest',
      'ResourceApprovalRequest',
      'PromptApprovalRequest',
      'NewEmaOrgRequest',
      'NewEmaIssuerRequest',
      'NewEmaPolicyRequest',
      'NewEmaLinkRequest',
      'ConfirmEmaLinkRequest',
      'EmaTokenRequest',
      'NewArtifactRequest',
      'PullArtifactRequest',
      'PairDeviceRequest',
      'DevicePairingDecisionRequest',
      'DeviceRegistrationRequest',
      'DeviceDecisionRequest',
      'DeviceEnrollRequest',
      'DeviceKeyRotationRequest',
      'DeviceRefusalRequest',
      'DeviceResultRequest',
      'FunctionRequest',
      'FunctionVersionRequest',
      'FunctionDraftTestRequest',
      'FunctionTestRequest',
      'FunctionDecisionRequest',
      'FunctionRestoreRequest',
      'FunctionRollbackRequest',
      'SwarmQuoteRequest',
      'SwarmStartRequest',
      'SwarmDecisionRequest',
      'SwarmEmptyRequest',
      'SwarmLowerLimitsRequest',
      'SwarmGitHubSignInRequest',
    ]) {
      expect(schemas[name]?.additionalProperties, name).toBe(false);
    }
  });
});
