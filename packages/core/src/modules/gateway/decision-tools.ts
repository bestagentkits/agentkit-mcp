import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import { RouteResultView, SearchResultView } from '../../decisions/decision-engine.js';
import type { SkillProvider } from '../../skills/skill-provider.js';
import { jsonResult } from '../../tools/tool-results.js';
import { mcpAccess } from './capability-candidates.js';
import type { GatewayContext } from './context.js';
import { DecisionProviderView } from './decision-provider-store.js';
import { providerStatus } from './decision-rerank.js';
import {
  chargeDecisionQuery,
  type DecisionCaller,
  DecisionTestInput,
  DecisionTestResultView,
  RerankRouteInput,
  RouteInput,
  readVisibleDecisionConfig,
  routeDecision,
  SearchInput,
  searchCapabilities,
  testDecision,
} from './decision-service.js';
import { DecisionConfigView } from './decision-store.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { rateLimitedToolResult } from './rate-limit.js';

/** The unified discovery and Decision Layer tools; each needs `mcp:discover`. */
export const DECISION_TOOL_NAMES = [
  'capabilities_search',
  'decisions_route',
  'decisions_test',
  'decisions_get_config',
] as const;
const [SEARCH, ROUTE, TEST, GET_CONFIG] = DECISION_TOOL_NAMES;

const NOT_A_GRANT = 'A result never grants permission: using it still passes every policy and approval.';
const RERANK_NOTE =
  "With rerank (or the owner's rerankByDefault), the owner's own model provider may reorder the candidates; it sees " +
  'only the task and their ids, kinds, names and short descriptions, and any failure answers the deterministic order. ';

/**
 * Register the unified capability search and the Decision Layer for one caller holding
 * `mcp:discover`. Every answer is built from the caller's own candidate set, which the token's scopes
 * narrow further: upstream tools and content need `mcp:invoke`, skills `skills:read`. Searches and
 * routes count against the `decision_query` limit. No upstream MCP server and no model is contacted;
 * listing skills may warm library releases from the public skills registry, as `skills/list` does.
 *
 * With `rerankEnabled` (`DECISION_RERANK_ENABLED`), `decisions_route` also accepts `rerank` and may
 * call the owner's own model provider, and `decisions_get_config` adds the non-secret provider
 * status. Off, the tools and their schemas are exactly the deterministic ones. No tool accepts or
 * returns a provider key: keys are set through the management API only.
 */
export function registerDecisionTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  skills: SkillProvider | undefined,
  rerankEnabled = false,
): void {
  const caller = async (): Promise<DecisionCaller> => ({
    ctx: await load(),
    principal,
    skills,
    access: mcpAccess(principal),
  });

  server.registerTool(
    SEARCH,
    {
      title: 'Search every capability',
      description:
        'One keyword search across the upstream tools, skills, resources and prompts you may use.\n\n' +
        `Best first, of every kind unless kinds names some; each result says how to use it. ${NOT_A_GRANT}`,
      inputSchema: SearchInput,
      outputSchema: SearchResultView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) =>
      guarded(async () => {
        const call = await caller();
        const limited = await chargeDecisionQuery(call.ctx, principal, 'gateway.decisions.search');
        if (limited) return rateLimitedToolResult(limited);
        return jsonResult(await searchCapabilities(call, input));
      }),
  );

  server.registerTool(
    ROUTE,
    {
      title: 'Recommend capabilities for a task',
      description:
        'Recommend the capabilities you may use for a task, ranked with an explanation.\n\n' +
        'The tools, skills, resources and prompts are ranked deterministically; the explanation gives identity and ' +
        'version, matched terms, applied preference rules, trust and compatibility. ' +
        `Uses your decision config (decisions_get_config): kinds defaults to the kinds it names, and limit is capped by its maxRecommendations. ${rerankEnabled ? RERANK_NOTE : ''}${NOT_A_GRANT}`,
      inputSchema: rerankEnabled ? RerankRouteInput : RouteInput,
      outputSchema: RouteResultView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) =>
      guarded(async () => {
        const call = await caller();
        const limited = await chargeDecisionQuery(call.ctx, principal, 'gateway.decisions.route');
        if (limited) return rateLimitedToolResult(limited);
        return jsonResult(await routeDecision(call, input));
      }),
  );

  server.registerTool(
    TEST,
    {
      title: 'Dry-run a decision config',
      description:
        'Dry-run a decision config on a sample task; nothing changes.\n\n' +
        'Routes the task with a config you supply (or your stored one) to show how preference rules reorder ' +
        'recommendations. Change the stored config through the management API.',
      inputSchema: DecisionTestInput,
      outputSchema: DecisionTestResultView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) =>
      guarded(async () => {
        const call = await caller();
        const limited = await chargeDecisionQuery(call.ctx, principal, 'gateway.decisions.test');
        if (limited) return rateLimitedToolResult(limited);
        return jsonResult(await testDecision(call, input));
      }),
  );

  server.registerTool(
    GET_CONFIG,
    {
      title: 'Read your decision config',
      description:
        'Read your Decision Layer config: preference rules and routing limits.\n\n' +
        'Preference rules prefer or avoid by kind, connection or tag; the config also sets the kinds routing ' +
        'recommends and the most recommendations. Preferences only; they never widen what you may use.' +
        (rerankEnabled ? ' Also the non-secret status of your rerank model provider (never its key).' : ''),
      inputSchema: z.object({}).strict(),
      outputSchema: rerankEnabled ? DecisionConfigView.extend({ rerank: DecisionProviderView }) : DecisionConfigView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () =>
      guarded(async () => {
        const ctx = await load();
        const view = await readVisibleDecisionConfig(ctx, principal);
        return jsonResult(rerankEnabled ? { ...view, rerank: await providerStatus(ctx, principal) } : view);
      }),
  );
}
