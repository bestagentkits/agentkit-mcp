import type { SwarmRuntime } from '@agentkit-mcp/swarm';
import { hasScope, SCOPES, SWARM_SCOPES } from '../../auth/scopes.js';
import { logFailure } from '../../observability/log-line.js';
import { ensureSchema, ensureSchemaCounted } from '../../store/sql.js';
import { createSwarmService, type SwarmService } from '../../swarm/service.js';
import { createRateLimiter, type RateLimiter } from '../gateway/rate-limit.js';
import { createRunBudget, type RunCost, runBudgetFor } from '../gateway/run-budget.js';
import type { GatewayModule, ModuleServices } from '../module.js';
import { registerSwarmRoutes } from './rest.js';
import { registerSwarmTools, swarmScopeChallenge } from './tools.js';

export interface SwarmModuleOptions {
  /** The runtime this deployment reaches; the adapter knows how. Without it the module cannot run. */
  runtime?: SwarmRuntime | undefined;
  now?: () => number;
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
}

/** What the tools and routes of one request work with. */
export interface SwarmContext {
  service: SwarmService;
  rateLimiter: RateLimiter;
}

/** Two checks before any migration, as in the gateway's own scheduled run. */
const SCHEMA_CHECK_QUERIES = 2;

/**
 * AgentKit Swarm: durable agent runs on a separate runtime (ADR 0049). The gateway owns who may
 * run, what a person approved and what was spent; the runtime does the work. Off by default behind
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

  function contextOf({ db, audit, config }: ModuleServices): SwarmContext {
    if (!db || !options.runtime || !config.consoleOAuthClientId) throw new Error('Swarm is not available');
    return {
      service: createSwarmService({
        db,
        audit,
        runtime: options.runtime,
        now,
        deciderClientId: config.consoleOAuthClientId,
      }),
      rateLimiter: createRateLimiter(db, { now }),
    };
  }

  async function load(services: ModuleServices): Promise<SwarmContext> {
    const context = contextOf(services);
    if (services.db) await ensureSchema(services.db);
    return context;
  }

  return {
    id: 'swarm',
    description: 'Swarm: hand a piece of work to an agent that runs on its own, within a budget a person approved',
    scopes: SWARM_SCOPES,
    available,
    registerTools(server, services, principal) {
      if (!principal) return;
      registerSwarmTools(server, principal, {
        load: () => load(services),
        audit: services.audit,
        reads: hasScope(principal, SCOPES.swarmRead),
        runs: hasScope(principal, SCOPES.swarmRun),
      });
    },
    scopeChallenge: swarmScopeChallenge,
    registerRoutes: (app, services) => registerSwarmRoutes(app, services, () => load(services)),
    async runScheduled(services, { runBudget } = {}) {
      const { db, config } = services;
      if (!db || !available(services).ok) return null;
      const budget = createRunBudget(runBudget ?? runBudgetFor(config.scheduledRunBudget));
      try {
        budget.charge({ queries: Math.max(SCHEMA_CHECK_QUERIES, await ensureSchemaCounted(db)), fetches: 0 });
        const done = await contextOf(services).service.maintain(budget);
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
