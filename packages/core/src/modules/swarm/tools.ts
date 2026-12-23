import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { AuditSink } from '../../audit/audit.js';
import { SCOPES, type Scope } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { SwarmResult } from '../../swarm/failure.js';
import { SWARM_LIMITS } from '../../swarm/limits.js';
import { inputsFor } from '../../swarm/terms.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { guarded } from '../gateway/meta-shared.js';
import { consumeToolCall } from '../gateway/rate-limit.js';
import type { ScopeChallenge, ScopeChallengeContext } from '../module.js';
import type { SwarmContext } from './index.js';
import { ControlToolInput, EventsInput, LimitsToolInput, RunInput, StatusInput } from './schemas.js';

/** The scope of every Swarm tool. Approving a cost or allowing more has no tool: only a person can. */
export const SWARM_TOOL_SCOPES: Readonly<Record<string, Scope>> = {
  swarm_preview: SCOPES.swarmRead,
  swarm_start: SCOPES.swarmRun,
  swarm_status: SCOPES.swarmRead,
  swarm_events: SCOPES.swarmRead,
  swarm_result: SCOPES.swarmRead,
  swarm_limits: SCOPES.swarmRead,
  swarm_control: SCOPES.swarmRun,
};

const READS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** Only what an agent decides on; the rest of each answer is described by its own field names. */
const RunOutput = z.looseObject({ runId: z.string(), state: z.string(), finished: z.boolean() });

function answer<T extends object>(result: SwarmResult<T>, more: Record<string, unknown> = {}): CallToolResult {
  if (result.ok) return jsonResult({ ...result.value, ...more });
  const { code, message, remediation, retryable } = result.error;
  return toolError(code, message, remediation, { retryable });
}

export function swarmScopeChallenge({ authInfo, request }: ScopeChallengeContext): ScopeChallenge | undefined {
  const name = request.method === 'tools/call' ? request.params?.name : undefined;
  if (!authInfo || typeof name !== 'string' || !Object.hasOwn(SWARM_TOOL_SCOPES, name)) return undefined;
  const args = request.params?.arguments;
  const lowers = name === 'swarm_limits' && !!args && typeof args === 'object' && Object.keys(args).length > 0;
  const scope = lowers ? SCOPES.swarmRun : SWARM_TOOL_SCOPES[name];
  if (!scope || authInfo.scopes.includes(scope)) return undefined;
  return { scopes: [scope], errorDescription: `This operation requires the ${scope} scope` };
}

export function registerSwarmTools(
  server: McpServer,
  principal: Principal,
  deps: { load(): Promise<SwarmContext>; audit: AuditSink; reads: boolean; runs: boolean; github: boolean },
): void {
  const { load, audit } = deps;
  const inputs = inputsFor(deps.github);
  /** Run an operation that changes something, within the caller's tool call limit. */
  const change = (request: ServerContext, run: (context: SwarmContext) => Promise<CallToolResult>) =>
    guarded(async () => {
      const context = await load();
      const { signal } = request.mcpReq;
      return (await consumeToolCall({ ...context, audit }, principal, { signal })) ?? run(context);
    });

  if (deps.reads) {
    server.registerTool(
      'swarm_preview',
      {
        title: 'Preview a Swarm run',
        description:
          'Show what a Swarm run would do, its spending limit and whether a person is asked first. Starts nothing.',
        inputSchema: inputs.preview,
        outputSchema: z.looseObject({ blockedBy: z.string().nullable() }),
        annotations: READS,
      },
      (input, request) => {
        const preview = async ({ service }: SwarmContext) => answer(await service.preview(principal, input));
        // Looking up a repository costs requests to GitHub, so it counts as a call that does something.
        return deps.github && input.repository ? change(request, preview) : guarded(async () => preview(await load()));
      },
    );
    server.registerTool(
      'swarm_status',
      {
        title: 'Check Swarm runs',
        description: 'Read the state, progress and spend of one Swarm run, or list the latest runs.',
        inputSchema: StatusInput,
        outputSchema: z.looseObject({ state: z.string().optional(), runs: z.array(RunOutput).optional() }),
        annotations: READS,
      },
      ({ runId }) =>
        guarded(async () => {
          const { service } = await load();
          return runId
            ? answer(await service.status(principal, runId))
            : answer(await service.list(principal, { limit: SWARM_LIMITS.listPageDefault, offset: 0 }));
        }),
    );
    server.registerTool(
      'swarm_events',
      {
        title: 'Read Swarm run events',
        description:
          'Read what a Swarm run did, in order, after a cursor. Pass `nextAfter` back as `after` to continue, also after a lost connection.',
        inputSchema: EventsInput,
        outputSchema: z.looseObject({ events: z.array(z.looseObject({})), nextAfter: z.number() }),
        annotations: READS,
      },
      ({ runId, ...page }) => guarded(async () => answer(await (await load()).service.events(principal, runId, page))),
    );
    server.registerTool(
      'swarm_result',
      {
        title: 'Get a Swarm run result',
        description:
          'Read the outcome of a finished Swarm run: summaries, files, external effects and final spend; `chargedMicros` never passes its limit. A partial run lists what is missing. Fetch ready `files` with artifact_get by `artifactId`.',
        inputSchema: RunInput,
        outputSchema: z.looseObject({ state: z.string() }),
        annotations: READS,
      },
      ({ runId }) => guarded(async () => answer(await (await load()).service.result(principal, runId))),
    );
  }

  if (deps.reads) {
    server.registerTool(
      'swarm_limits',
      {
        title: 'Spending limits',
        description:
          'Read what Swarm runs may cost, each and per day, and what is left today. With an amount, lower that limit at once, only when the person asks for it. Only the person can raise or remove one, at `settingsUrl`.',
        inputSchema: LimitsToolInput,
        outputSchema: z.looseObject({ leftTodayMicros: z.number().nullable() }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (input, request) =>
        input.perRunMicros === undefined && input.perDayMicros === undefined
          ? guarded(async () => answer(await (await load()).service.limits(principal)))
          : change(request, async ({ service }) => answer(await service.lowerLimits(principal, input))),
    );
  }

  if (deps.runs) {
    server.registerTool(
      'swarm_start',
      {
        title: 'Start a Swarm run',
        description:
          'Hand a goal to an agent that works on its own, also after you disconnect.\n\n' +
          'It starts at once when it fits the spending limits. Otherwise it answers `approval_required`: tell the person `message`, and repeat the same call once they decided. ' +
          'Repeating it later returns the same run and never starts a second one.',
        inputSchema: inputs.start,
        outputSchema: z.looseObject({ status: z.enum(['approval_required', 'started']) }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      (input, request) =>
        change(request, async ({ service }) => {
          const started = await service.start(principal, input, 'mcp');
          const waits = started.ok && started.value.status === 'approval_required';
          return answer(started, {
            next: waits
              ? 'Tell the person `message`. Once they decided, repeat this call unchanged.'
              : 'Tell the person `message`. Follow it with swarm_status; read swarm_result once it is finished.',
          });
        }),
    );
    server.registerTool(
      'swarm_control',
      {
        title: 'Control a Swarm run',
        description:
          'Pause, resume, cancel or steer a Swarm run you started, or purge the content of a finished one for good. Raising its limit is up to a person.',
        inputSchema: ControlToolInput,
        outputSchema: RunOutput,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      ({ runId, action, text, requestId }, request) =>
        change(request, async ({ service }) =>
          answer(
            await service.control(
              principal,
              runId,
              action === 'steer' ? { action, text: text ?? '', requestId } : { action, requestId },
            ),
          ),
        ),
    );
  }
}
