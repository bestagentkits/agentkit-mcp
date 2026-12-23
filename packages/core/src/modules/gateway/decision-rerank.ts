import type { Principal } from '../../auth/verifier.js';
import { RerankError, type Reranker } from '../../decisions/decision-engine.js';
import { createProviderChain, type RerankAttempt } from '../../decisions/rerank-provider.js';
import { logFailure } from '../../observability/log-line.js';
import { stoppedAt } from '../../policy/owner-stop.js';
import type { GatewayContext } from './context.js';
import {
  type DecisionProviderView,
  openProviderKeys,
  providerView,
  readProviders,
  resealProviderKeys,
} from './decision-provider-store.js';
import { DAY_MS } from './limits.js';
import { consumeOwnerBudget, peekOwnerBudget } from './rate-limit.js';

/**
 * The opt-in semantic rerank of a route with the owner's own model provider. A route is reranked
 * only when the instance turns the feature on, the caller is a person or delegated actor acting on
 * its own rows, the owner configured a provider, and the request (or the owner's
 * `rerankByDefault`) asks for it. Everything else routes deterministically and contacts nothing.
 */

/** The counter key of the owner's daily rerank budget. */
export const RERANK_BUDGET_KEY = 'decision_rerank';

/**
 * Service principals work in their own tenant, which has no provider config; an enterprise
 * principal acts for an organization that never approved the linked user's model provider, so its
 * task text is never sent to it. Both always route deterministically.
 */
export function callerMayRerank(principal: Principal): boolean {
  return principal.kind !== 'service' && principal.kind !== 'enterprise';
}

/** What a route needs to try the owner's providers. */
export interface RerankPlan {
  reranker: Reranker;
  timeoutMs: number;
  maxCandidates: number;
}

/**
 * The rerank plan of one route, or undefined when this route stays deterministic. Reads the owner's
 * provider row once (none when the feature is off, the caller may not rerank, or the request says
 * `rerank: false`), and the owner's stop once when it would rerank: a stopped agent spends nothing of
 * the owner's. The keys are opened only when the engine actually calls the reranker.
 */
export async function rerankPlanFor(
  ctx: GatewayContext,
  principal: Principal,
  requested: boolean | undefined,
): Promise<RerankPlan | undefined> {
  const fetchImpl = ctx.rerankFetch;
  if (!ctx.config.decisionRerankEnabled || !fetchImpl || requested === false || !callerMayRerank(principal)) {
    return undefined;
  }
  const owner = principal.subject;
  const stored = await readProviders(ctx.db, owner);
  const settings = stored?.settings;
  if (!stored || !settings || !(requested ?? settings.rerankByDefault)) return undefined;
  if ((await stoppedAt(ctx.db, principal)) !== null) return undefined;
  const attempts = async (): Promise<RerankAttempt[]> => {
    let keys: string[];
    try {
      keys = await openProviderKeys(ctx.vault, owner, stored.envelope);
    } catch (error) {
      logFailure('gateway.decisions', 'provider_keys_unavailable', error);
      throw new RerankError('provider_error', 'the stored provider keys cannot be opened');
    }
    if (keys.length !== settings.providers.length) {
      throw new RerankError('provider_error', 'the stored provider keys do not match the providers');
    }
    if (ctx.vault.needsRotation(stored.envelope)) await resealProviderKeys(ctx.db, ctx.vault, owner, stored, keys);
    return settings.providers.map((target, index) => ({ target, key: keys[index] as string }));
  };
  return {
    timeoutMs: settings.timeoutMs,
    maxCandidates: settings.maxCandidates,
    reranker: createProviderChain({
      fetch: fetchImpl,
      attempts,
      admit: () =>
        consumeOwnerBudget(
          ctx.db,
          owner,
          RERANK_BUDGET_KEY,
          { windowMs: DAY_MS, limit: settings.maxCallsPerDay },
          ctx.now(),
        ),
    }),
  };
}

/**
 * The non-secret provider status the caller may see: none for a caller that may not rerank (no
 * query), else the owner's stored targets and limits with today's budget use. Two queries.
 */
export async function providerStatus(ctx: GatewayContext, principal: Principal): Promise<DecisionProviderView> {
  if (!callerMayRerank(principal)) return providerView(null, 0, false);
  const owner = principal.subject;
  const stored = await readProviders(ctx.db, owner);
  const used = stored ? await peekOwnerBudget(ctx.db, owner, RERANK_BUDGET_KEY, DAY_MS, ctx.now()) : 0;
  return providerView(stored, used, true);
}
