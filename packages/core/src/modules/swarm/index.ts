import type { SwarmRuntime, ToolAnswer } from '@agentkit-mcp/swarm';
import { type ArtifactService, createArtifactService } from '../../artifacts/artifact-service.js';
import { hasScope, SCOPES, SWARM_SCOPES } from '../../auth/scopes.js';
import { logFailure } from '../../observability/log-line.js';
import { ensureSchema, ensureSchemaCounted } from '../../store/sql.js';
import { personalCloud } from '../../swarm/cloudflare.js';
import { callConnectedTool, connectedTools } from '../../swarm/connected-tools.js';
import type { GitHubConnector, GitHubStatusConnector } from '../../swarm/github-connection.js';
import type { ModelPreset } from '../../swarm/limits.js';
import { ownerRuntime } from '../../swarm/owner-runtime.js';
import { runLibrary, runSkillSources } from '../../swarm/run-skills.js';
import { createSwarmService, type SwarmService } from '../../swarm/service.js';
import { createSwarmStore } from '../../swarm/store.js';
import { createStatusComments, type StatusComments } from '../../swarm/triggers/comments.js';
import { createTriggerService, type TriggerService } from '../../swarm/triggers/service.js';
import { findJobForPrincipal } from '../../tasks/job-store.js';
import { createCredentialVault, parseKeyring } from '../../upstream/credential-vault.js';
import { jobPrincipal } from '../gateway/catalog-refresh-jobs.js';
import type { GatewayContext } from '../gateway/context.js';
import { createRateLimiter, type RateLimiter } from '../gateway/rate-limit.js';
import { createRunBudget, type RunCost, runBudgetFor } from '../gateway/run-budget.js';
import type { GatewayModule, ModuleServices } from '../module.js';
import { registerSwarmRoutes } from './rest.js';
import { registerSwarmTools, swarmScopeChallenge } from './tools.js';

export interface SwarmModuleOptions {
  /** The runtime this deployment reaches; the adapter knows how. Without it the module cannot run. */
  runtime?: SwarmRuntime | undefined;
  documentReader?: import('@agentkit-mcp/swarm').DocumentReader | undefined;
  now?: () => number;
  /** Longest a call waits for room in the rate limit; 0 refuses at once. */
  callWaitMs?: number;
  /** The model of new requests. Defaults to the shipped preset. */
  preset?: ModelPreset;
  /** The service with the GitHub App, for SWARM_GITHUB_ENABLED. Without it coding runs are refused. */
  github?: GitHubConnector | undefined;
  /**
   * The gateway's own call path, where the runtime can call back into this instance. Without it no run
   * gets connected tools, whatever SWARM_TOOLS_ENABLED says.
   */
  gatewayContext?: ((services: ModuleServices) => Promise<GatewayContext>) | undefined;
  /** The entrypoint that writes status comments. Without it triggered work leaves none. */
  githubStatus?: GitHubStatusConnector | undefined;
}

/** What one scheduled pass did, and what it left of the invocation's budget. */
export interface SwarmMaintenanceResult {
  reconciled: number;
  failed: number;
  purged: number;
  budgetRemaining: RunCost;
}

export interface SwarmModule extends GatewayModule {
  /** Pick up runs nobody reads and delete old records. Null, without any query, while Swarm is off. */
  runScheduled(services: ModuleServices, options?: { runBudget?: RunCost }): Promise<SwarmMaintenanceResult | null>;
  /** One call of a connected tool for a run of this gateway (ADR 0074). The answer is for the agent. */
  callTool(services: ModuleServices, call: unknown): Promise<ToolAnswer>;
}

/** What the tools and routes of one request work with. */
export interface SwarmContext {
  service: SwarmService;
  /** Present with SWARM_GITHUB_TRIGGERS_ENABLED and a GitHub App. */
  triggers?: TriggerService;
  /** Present together with `triggers`. */
  comments?: StatusComments;
  rateLimiter: RateLimiter;
  /** Longest a call waits for room in the rate limit; the gateway's preset by default. */
  callWaitMs?: number;
}

/** Two checks before any migration, as in the gateway's own scheduled run. */
const SCHEMA_CHECK_QUERIES = 2;
/** The status comments of one scheduled pass, and what one of them costs. */
const COMMENT_BATCH = 5;
const COMMENT_COST: RunCost = { queries: 4, fetches: 1 };

/**
 * AgentKit Swarm: durable agent runs on a separate runtime (ADR 0049). The gateway owns who may
 * run, within which limits, and what was spent; the runtime does the work. Off by default behind
 * `SWARM_ENABLED`.
 */
export function createSwarmModule(options: SwarmModuleOptions = {}): SwarmModule {
  const now = options.now ?? Date.now;

  function available(services: ModuleServices): { ok: true } | { ok: false; reason: string } {
    if (!services.config.swarmEnabled) return { ok: false, reason: 'needs SWARM_ENABLED=true' };
    if (!services.db) return { ok: false, reason: 'needs a database binding' };
    if (!options.runtime) return { ok: false, reason: 'needs a connection to a Swarm runtime' };
    return { ok: true };
  }

  /** File storage as the gateway module uses it, minus uploads and pulls, which stay with that module. */
  async function artifactsOf({
    db,
    audit,
    config,
    artifactStorage,
  }: ModuleServices): Promise<ArtifactService | undefined> {
    if (!db || !artifactStorage || !config.artifactsEnabled || !config.dataEncryptionKeys) return undefined;
    return createArtifactService({
      db,
      vault: createCredentialVault(await parseKeyring(config.dataEncryptionKeys, config.dataEncryptionKeyId)),
      storage: artifactStorage,
      audit,
      now,
      origin: new URL(config.resourceUrl).origin,
      maxBytes: config.artifactsMaxBytes,
      transferHosts: [],
      pullFetch: () => {
        throw new Error('Swarm pulls no files');
      },
    });
  }

  async function contextOf(services: ModuleServices): Promise<SwarmContext> {
    const { db, audit, config } = services;
    if (!db || !options.runtime || !config.consoleOAuthClientId) throw new Error('Swarm is not available');
    const { origin } = new URL(config.resourceUrl);
    const service = createSwarmService({
      db,
      audit,
      runtime: ownerRuntime(db, config, options.runtime),
      cloudFor: (owner) => personalCloud(db, config, owner),
      requireDirectModel: config.environment === 'production' && config.resourceUrl === 'https://mcp.agentkit.best/mcp',
      now,
      deciderClientId: config.consoleOAuthClientId,
      limitsClientId: config.swarmLimitsClientId,
      events: config.mcpEventsEnabled,
      pages: {
        console: `${origin}/console/swarm`,
        // The account page belongs to the issuer that also shows the approvals; no other has one. It
        // can only raise a limit where this gateway takes its client.
        limits:
          config.swarmLimitsClientId && config.approvalPageUrl === `${config.issuer}/account/mcp/approvals`
            ? `${config.issuer}/account/mcp/spending`
            : null,
      },
      artifacts: await artifactsOf(services),
      documentReader: options.documentReader,
      ...(config.swarmGitHubEnabled ? { github: { connector: options.github ?? null, origin } } : {}),
      ...(config.swarmSkillsEnabled ? { skills: await runSkillSources(runLibrary(services)) } : {}),
      ...(config.swarmToolsEnabled && options.gatewayContext
        ? { tools: connectedTools(await options.gatewayContext(services)) }
        : {}),
      previewDomain: config.swarmPreviewDomain,
      ciFix: config.swarmCiFixEnabled,
      g2Limits: config.swarmG2LimitsEnabled === true,
      channelSlots: config.environment === 'production' && config.resourceUrl === 'https://mcp.agentkit.best/mcp',
      openCodeOwner: config.swarmOpenCodeOwner,
      ownerOnly: config.swarmOwnerOnly,
      ...(options.preset ? { preset: options.preset } : {}),
      ...(config.swarmRetention ? { retention: config.swarmRetention } : {}),
      ...(config.swarmOperatorLimits ? { operatorLimits: config.swarmOperatorLimits } : {}),
      ...(config.swarmIssuesPerRun ? { issuesPerRun: config.swarmIssuesPerRun } : {}),
    });
    const rateLimiter = createRateLimiter(db, { now });
    const comments =
      config.swarmGitHubTriggersEnabled && options.github
        ? createStatusComments({ db, now, connector: options.githubStatus, consoleUrl: `${origin}/console/swarm` })
        : undefined;
    const triggers =
      comments && options.github
        ? createTriggerService({
            comments,
            db,
            audit,
            now,
            deciderClientId: config.consoleOAuthClientId,
            swarm: service,
            github: options.github,
            rateLimiter,
            ownerSubject: config.ownerSubject,
          })
        : undefined;
    return {
      service,
      ...(triggers ? { triggers } : {}),
      ...(comments ? { comments } : {}),
      rateLimiter,
      ...(options.callWaitMs === undefined ? {} : { callWaitMs: options.callWaitMs }),
    };
  }

  async function load(services: ModuleServices): Promise<SwarmContext> {
    const context = await contextOf(services);
    if (services.db) await ensureSchema(services.db);
    return context;
  }

  return {
    id: 'swarm',
    area: 'cloud agents (Swarm)',
    description:
      'Swarm: hand a piece of work to an agent that runs on its own, within the spending limits of the person',
    scopes: SWARM_SCOPES,
    available,
    registerTools(server, services, principal) {
      if (!principal) return;
      registerSwarmTools(server, principal, {
        load: () => load(services),
        audit: services.audit,
        resourceUrl: services.config.consoleEnabled ? services.config.resourceUrl : undefined,
        reads: hasScope(principal, SCOPES.swarmRead),
        async task(id) {
          if (!services.config.mcpTasksEnabled || !services.db) return;
          const found = await findJobForPrincipal(services.db, jobPrincipal(principal), id, now());
          return found.found ? found.job : undefined;
        },
        runs: hasScope(principal, SCOPES.swarmRun),
        github: services.config.swarmGitHubEnabled,
        skills: services.config.swarmSkillsEnabled,
        tools: services.config.swarmToolsEnabled,
        extended: services.config.swarmToolsExtended,
      });
    },
    scopeChallenge: swarmScopeChallenge,
    registerRoutes: (app, services) => registerSwarmRoutes(app, services, () => load(services)),
    async endStoppedWork(services, owner) {
      await (await load(services)).service.endStopped(owner);
    },
    async callTool(services, call) {
      const { db, config } = services;
      if (!db || !config.swarmToolsEnabled || !options.gatewayContext || !available(services).ok) {
        return { text: 'This gateway gives runs no connected tools', isError: true };
      }
      await ensureSchema(db);
      const gateway = await options.gatewayContext(services);
      return callConnectedTool(gateway, createSwarmStore(db), gateway.audit, call, config.swarmToolsExtended);
    },
    async runScheduled(services, { runBudget } = {}) {
      const { db, config } = services;
      if (!db || !available(services).ok) return null;
      const budget = createRunBudget(runBudget ?? runBudgetFor(config.scheduledRunBudget));
      try {
        budget.charge({ queries: Math.max(SCHEMA_CHECK_QUERIES, await ensureSchemaCounted(db)), fetches: 0 });
        const context = await contextOf(services);
        const done = await context.service.maintain(budget);
        // After the runs were read, so that a run that just ended is told in the same pass.
        let room = 0;
        const all = (count: number) => ({
          queries: COMMENT_COST.queries * count + 1,
          fetches: COMMENT_COST.fetches * count,
        });
        while (room < COMMENT_BATCH && budget.canAfford(all(room + 1))) room += 1;
        if (context.comments && room > 0) {
          budget.charge(all(await context.comments.postDue(room)));
        }
        return { ...done, budgetRemaining: budget.remaining() };
      } catch (error) {
        logFailure('gateway.swarm', 'maintenance_failed', error);
        return { reconciled: 0, failed: 1, purged: 0, budgetRemaining: budget.remaining() };
      }
    },
  };
}

/** The module without a runtime: an adapter replaces it with one that is connected. */
export const swarmModule: SwarmModule = createSwarmModule();
