import { CONTRACT_LIMITS, isTerminalRunState, type ToolAnswer, ToolCallSchema } from '@agentkit-mcp/swarm';
import { routeOf, routeStatement } from '../apivault/device/device-store.js';
import { parseSharedServerName } from '../apivault/sharing-model.js';
import { type AuditSink, holdsObviousSecret } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { hasScope, SCOPES } from '../auth/scopes.js';
import { capText, policyRow } from '../catalog/index.js';
import type { GatewayContext } from '../modules/gateway/context.js';
import { detachedRequest } from '../modules/gateway/detached-request.js';
import { hiddenReason, invokeTool, onlyReads } from '../modules/gateway/invoke-tool.js';
import { REQUEST_CALL_TIMEOUT_MS } from '../modules/gateway/limits.js';
import { enabledServer, isToolResult } from '../modules/gateway/meta-shared.js';
import { logFailure } from '../observability/log-line.js';
import { evaluatePolicy } from '../policy/evaluate.js';
import type { EncryptedCredential } from '../upstream/credential-vault.js';
import { revealsSecret } from '../upstream/upstream-error.js';
import { fail, type SwarmResult } from './failure.js';
import type { SwarmStore } from './store.js';
import type { ConnectedToolsInput, PinnedTool } from './tool-inputs.js';

/**
 * Read-only connected tools of a run (ADR 0074). The gateway resolves them when the run is asked for,
 * pins them by fingerprint, and calls them itself as a principal that can do nothing else. The runtime
 * names a tool by its alias only, and never sees a server, a credential or an owner.
 */

export interface ConnectedTools {
  /** Against what this caller may use now. All are taken or the request is refused. */
  resolve(principal: Principal, asked: ConnectedToolsInput): Promise<SwarmResult<PinnedTool[]>>;
  /** What the run keeps for its calls: the pins, and who asked, sealed. */
  seal(principal: Principal, pins: readonly PinnedTool[]): Promise<string>;
}

interface Kept {
  v: 1;
  requester: string;
  tools: Pick<PinnedTool, 'alias' | 'connectionId' | 'tool' | 'fingerprint'>[];
}
type Requester = Pick<Principal, 'clientId' | 'kind' | 'grantId' | 'actors'>;

const BINDING = 'swarm-tools';
const PURPOSE = 'gateway.swarm_tools';

/** A name the agent can write, from the names the person reads. */
function aliasOf(connection: string, tool: string, taken: ReadonlySet<string>): string {
  const base =
    `${connection}_${tool}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60) || 'tool';
  let alias = base;
  for (let n = 2; taken.has(alias); n += 1) alias = `${base}_${n}`;
  return alias;
}

export function connectedTools(ctx: GatewayContext): ConnectedTools {
  async function resolveOne(
    principal: Principal,
    asked: ConnectedToolsInput[number],
    taken: ReadonlySet<string>,
  ): Promise<SwarmResult<PinnedTool>> {
    const owner = principal.subject;
    const refused = (why: string) =>
      fail('tool_not_usable', `The tool "${asked.tool}" of "${asked.connection}" ${why}. Nothing was started`);
    const unknown = () => refused('is not one of the connected tools you can use');
    if (parseSharedServerName(asked.connection)) return refused('is of a shared collection, which a run cannot use');
    const profile = await ctx.profiles.effective(owner);
    const connection = await enabledServer(ctx, owner, asked.connection, profile);
    if (isToolResult(connection)) return unknown();
    const tool = await ctx.catalog.get(owner, connection.id, asked.tool);
    if (!tool || (await hiddenReason(ctx, owner, profile, tool))) return unknown();
    if (!onlyReads(tool)) return refused('is not marked as only reading, and a run can only read');
    // A run has no web tools, so a server that says its tool reaches the open world is not one to hand it. A
    // REST operation carries that hint by construction, and calls only the host its owner configured.
    if (connection.kind !== 'rest' && tool.annotations?.openWorldHint === true) {
      return refused('says that it reaches outside its own system, which a run cannot use');
    }
    // Decided as an unattended call: no permission mode counts, and nobody can be asked during the run.
    const decision = await evaluatePolicy(ctx.db, { subject: owner, action: 'invoke', tool: policyRow(tool) });
    if (decision.effect !== 'allow') return refused('needs an approval or is denied, and a run cannot ask');
    if (connection.kind === 'rest') {
      const route = routeOf(await routeStatement(ctx.db, owner, connection.id).first());
      if (route) return refused('runs on a device of yours, which a run cannot use');
    }
    const schema = tool.inputSchema;
    if (schema?.type !== 'object') return refused('has no object input schema');
    if (JSON.stringify(schema).length > CONTRACT_LIMITS.toolSchemaChars) {
      return refused('has an input schema too large for a run');
    }
    return {
      ok: true,
      value: {
        alias: aliasOf(connection.name, tool.name, taken),
        connectionId: connection.id,
        connection: connection.name,
        tool: tool.name,
        fingerprint: tool.fingerprint,
        description: capText(tool.description ?? '', CONTRACT_LIMITS.toolDescriptionChars),
        inputSchema: schema as Record<string, unknown>,
      },
    };
  }

  return {
    async resolve(principal, asked) {
      // A machine client has no person who owns the connections and reads what is asked for.
      if (principal.kind === 'service') return fail('tool_not_usable', 'A service client cannot give a run tools');
      for (const scope of [SCOPES.mcpDiscover, SCOPES.mcpInvoke]) {
        if (!hasScope(principal, scope)) return fail('insufficient_scope', `Connected tools need ${scope}`);
      }
      const pins: PinnedTool[] = [];
      for (const one of asked) {
        const found = await resolveOne(principal, one, new Set(pins.map(({ alias }) => alias)));
        if (!found.ok) return found;
        pins.push(found.value);
      }
      return { ok: true, value: pins };
    },
    async seal(principal, pins) {
      const requester: Requester = {
        clientId: principal.clientId,
        kind: principal.kind,
        ...(principal.grantId === undefined ? {} : { grantId: principal.grantId }),
        ...(principal.actors === undefined ? {} : { actors: principal.actors }),
      };
      const kept: Kept = {
        v: 1,
        requester: JSON.stringify(
          await ctx.vault.sealData(requester, { owner: principal.subject, connectionId: BINDING }, PURPOSE),
        ),
        tools: pins.map(({ alias, connectionId, tool, fingerprint }) => ({ alias, connectionId, tool, fingerprint })),
      };
      return JSON.stringify(kept);
    },
  };
}

const refusal = (text: string): ToolAnswer => ({ text, isError: true });

const WITHHELD =
  'The answer of this tool held what looks like a credential, so it was withheld. Do not call it again for the same thing.';
const CUT = '\n[cut: the answer was longer than a run can take]';

interface ContentItem {
  type?: string;
  text?: string;
  resource?: { text?: string };
}

/** The text of a result. Other content, like images, cannot reach the agent. */
function textOf(result: { content?: unknown; structuredContent?: unknown }): string {
  const items = (Array.isArray(result.content) ? result.content : []) as ContentItem[];
  const parts = items.map((item) => item.text ?? item.resource?.text ?? `[${item.type ?? 'content'} left out]`);
  if (parts.length === 0 && result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
  return parts.join('\n');
}

/**
 * One call of a connected tool for a run. Everything about who calls comes from the run the gateway
 * stored: the runtime names a run, an assignment of it and an alias. Never throws.
 */
export async function callConnectedTool(
  ctx: GatewayContext,
  store: SwarmStore,
  audit: AuditSink,
  raw: unknown,
): Promise<ToolAnswer> {
  const parsed = ToolCallSchema.safeParse(raw);
  if (!parsed.success) return refusal('The call was not understood');
  const { runId, assignmentId, alias, arguments: args } = parsed.data;
  if (JSON.stringify(args).length > CONTRACT_LIMITS.toolChars) return refusal('The arguments are too long');
  try {
    const run = await store.runForTools(runId);
    if (!run?.connectedTools) return refusal('This run has no connected tools');
    const { owner } = run;
    const kept = JSON.parse(run.connectedTools) as Kept;
    const requester = (await ctx.vault.openData(
      JSON.parse(kept.requester) as EncryptedCredential,
      { owner, connectionId: BINDING },
      PURPOSE,
    )) as Requester;
    const principal: Principal = {
      ...requester,
      subject: owner,
      scopes: [SCOPES.mcpInvoke],
      expiresAt: 0,
    };
    const deny = async (reason: string, text: string) => {
      await audit.record(principal, {
        action: 'swarm.tool.call',
        outcome: 'denied',
        target: runId,
        detail: { runId, assignmentId, reason },
      });
      return refusal(text);
    };
    const live =
      (run.phase === 'starting' || run.phase === 'running') &&
      run.submittedAt !== null &&
      !(run.state !== 'starting' && isTerminalRunState(run.state)) &&
      run.ending === null &&
      !run.ownerPaused &&
      !run.withheld &&
      ctx.now() < run.deadlineAt;
    if (!live) return deny('run_over', 'This run no longer works, so no tool may be called');
    if (!run.request.assignments.some(({ id }) => id === assignmentId)) {
      return deny('unknown_assignment', 'This run has no such assignment');
    }
    if (!(await store.mayWork(owner, run.clientId))) {
      return deny('stopped', 'The owner stopped this work. End now, and do not retry');
    }
    const pin = kept.tools.find((one) => one.alias === alias);
    if (!pin)
      return deny('unknown_tool', `This run has no tool "${alias.slice(0, 64)}". Only its aliases can be called`);
    const connection = await ctx.connections.get(owner, pin.connectionId);
    if (!connection) return deny('server_not_found', 'The server of this tool is no longer connected');
    if (!(await store.countToolCall(owner, runId, CONTRACT_LIMITS.toolCalls))) {
      return deny('limit_reached', `This run used all its ${CONTRACT_LIMITS.toolCalls} tool calls`);
    }
    const secrets: string[] = [];
    const result = await invokeTool(
      ctx,
      principal,
      { server: connection.name, tool: pin.tool, arguments: args, fingerprint: pin.fingerprint },
      detachedRequest(AbortSignal.timeout(REQUEST_CALL_TIMEOUT_MS)),
      { unattended: { runId, assignmentId, connectionId: pin.connectionId, secrets }, newCall: true },
    );
    const text = textOf(result);
    const whole = `${JSON.stringify(result)}\n${text}`;
    // What this call sent, also escaped or encoded, and anything that looks like a credential.
    if (revealsSecret(whole, secrets) || holdsObviousSecret(whole)) {
      await audit.record(principal, {
        action: 'swarm.tool.call',
        outcome: 'denied',
        target: runId,
        detail: { runId, assignmentId, connectionId: pin.connectionId, tool: pin.tool, reason: 'secret_in_result' },
      });
      return refusal(WITHHELD);
    }
    return {
      text:
        text.length > CONTRACT_LIMITS.toolChars ? text.slice(0, CONTRACT_LIMITS.toolChars - CUT.length) + CUT : text,
      isError: result.isError === true,
    };
  } catch (error) {
    // Only the name of the error: arguments and answers never reach a log.
    logFailure('gateway.swarm', 'tool_call_failed', error);
    return refusal('The gateway could not make this call');
  }
}
