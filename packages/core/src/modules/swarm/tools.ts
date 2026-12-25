import type { CallToolResult, McpServer, ServerContext, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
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
  const { code, message, remediation, retryable, problems, correctedCall } = result.error;
  return toolError(code, message, remediation, {
    retryable,
    ...(problems ? { problems } : {}),
    ...(correctedCall ? { correctedCall } : {}),
  });
}

/** What `swarm_start` already lists about each field, or the tool's own description says. */
const SAID_ONCE = new Set(
  '$schema description minLength maxLength minItems maxItems minimum maximum exclusiveMinimum pattern'.split(' '),
);
/**
 * The same input, listed with its fields and types only: hosts read the listing in every session, and
 * `swarm_start` says the rest. The call is checked in full, and what it means to leave out the spending
 * limit is said in both.
 */
function listedBriefly<T>(schema: z.ZodType<T>): StandardSchemaWithJSON<unknown, T> {
  const brief = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(brief);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, inner]) => {
        if (SAID_ONCE.has(key)) return [];
        if (key === 'tools') return [[key, { type: 'array' }]];
        // The event types are checked on each call, and a refusal names them.
        if (key === 'types') return [[key, { ...(brief(inner) as object), items: { type: 'string' } }]];
        return [[key, key === 'capMicros' ? saying(inner) : brief(inner)]];
      }),
    );
  };
  const saying = (field: unknown) => {
    const { description } = field as { description?: string };
    return { description, ...(brief(field) as object) };
  };
  return listedAs(schema, brief);
}

/** Their bounds are checked on each call, and a refusal names them. */
const BOUNDLESS = new Set(['maxTokens', 'maxToolCalls', 'maxAssignments']);

/**
 * The same input without what says nothing to a caller: the largest safe integer as a bound, the bounds of
 * the counted limits, and the schema dialect, which is the default one.
 */
function listedPlainly<T>(schema: z.ZodType<T>): StandardSchemaWithJSON<unknown, T> {
  const plain = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(plain);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, inner]) => {
        if (key === '$schema' || (key === 'maximum' && inner === Number.MAX_SAFE_INTEGER)) return [];
        // The items are two names, which the description says in fewer characters than their schema.
        if (key === 'tools')
          return [[key, { type: 'array', description: (inner as { description?: string }).description }]];
        return [[key, BOUNDLESS.has(key) ? unbounded(plain(inner)) : plain(inner)]];
      }),
    );
  };
  const unbounded = (field: unknown) => {
    const { minimum: _, maximum: __, ...rest } = field as { minimum?: number; maximum?: number };
    return rest;
  };
  return listedAs(schema, plain);
}

/** The schema that checks the calls, listed the way `change` leaves it. */
function listedAs<T>(schema: z.ZodType<T>, change: (listed: unknown) => unknown): StandardSchemaWithJSON<unknown, T> {
  const standard = schema['~standard'];
  return {
    '~standard': {
      ...standard,
      jsonSchema: {
        input: (options) => change(standard.jsonSchema.input(options)) as Record<string, unknown>,
        output: (options) => standard.jsonSchema.output(options),
      },
    },
  };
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
  deps: {
    load(): Promise<SwarmContext>;
    audit: AuditSink;
    reads: boolean;
    runs: boolean;
    github: boolean;
    skills: boolean;
    tools: boolean;
  },
): void {
  const { load, audit } = deps;
  const inputs = inputsFor(deps.github, deps.skills, deps.tools);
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
          'Show its plan, its limit and whether a person is asked first. Free; starts nothing. Same input as swarm_start, without `idempotencyKey`.',
        inputSchema: listedBriefly(inputs.preview),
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
        description: 'Read the state, progress and spend of one Swarm run. Without `runId`, list the latest.',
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
        description: 'Read what a Swarm run did, in order. `assignmentId` and `types`, like `activity`, narrow it.',
        inputSchema: listedBriefly(EventsInput),
        outputSchema: z.looseObject({ events: z.array(z.unknown()), nextAfter: z.number() }),
        annotations: READS,
      },
      ({ runId, ...page }) => guarded(async () => answer(await (await load()).service.events(principal, runId, page))),
    );
    server.registerTool(
      'swarm_result',
      {
        title: 'Get a Swarm run result',
        description:
          'Read the summaries, files, drafts and spend of a finished Swarm run. For several issues, `outcome` has the next step of each. Fetch ready `files` with artifact_get by `artifactId`.',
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
          'Read what Swarm runs may cost and what is left. An amount (1000000 = 1 USD) lowers that limit at once, only when the person asks, with your `clientId` for this app only. Only they can raise it, at `settingsUrl`.',
        inputSchema: listedBriefly(LimitsToolInput),
        outputSchema: z.looseObject({ leftTodayMicros: z.number().nullable() }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (input, request) =>
        [input.perRunMicros, input.perDayMicros, input.perMonthMicros].every((amount) => amount === undefined)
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
          'Starts at once within the spending limits. Otherwise answers `approval_required`: tell the person `message`, and repeat the same call once they decided. ' +
          'Repeating never starts a second run.',
        inputSchema: listedPlainly(inputs.start),
        outputSchema: z.looseObject({ status: z.enum(['approval_required', 'started']) }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      (input, request) =>
        change(request, async ({ service }) => {
          const started = await service.start(principal, input, 'mcp');
          const waits = started.ok && started.value.status === 'approval_required';
          return answer(started, {
            next: waits
              ? 'Tell the person `message`, and `plan` if there is one. Once they decided, repeat this call unchanged.'
              : 'Tell the person `message`, and `run.plan` if there is one. Follow it with swarm_status; read swarm_result once it is finished.',
          });
        }),
    );
    server.registerTool(
      'swarm_control',
      {
        title: 'Control a Swarm run',
        description:
          'Pause, resume, cancel or steer a Swarm run you started, stop one of its issues for good, move one that has not started, or purge the content of a finished run.',
        inputSchema: listedPlainly(ControlToolInput),
        outputSchema: RunOutput,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      ({ runId, action, text, issue, before, requestId }, request) =>
        change(request, async ({ service }) =>
          answer(
            await service.control(
              principal,
              runId,
              action === 'steer'
                ? { action, text: text ?? '', issue, requestId }
                : action === 'stop_issue'
                  ? { action, issue: issue ?? 0, requestId }
                  : action === 'move_issue'
                    ? { action, issue: issue ?? 0, before, requestId }
                    : { action, requestId },
            ),
          ),
        ),
    );
  }
}
