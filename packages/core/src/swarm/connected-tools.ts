import {
  CONTRACT_LIMITS,
  EXTENDED_READS,
  isTerminalRunState,
  type ToolAnswer,
  ToolCallSchema,
} from '@agentkit-mcp/swarm';
import { routeOf, routeStatement } from '../apivault/device/device-store.js';
import { parseSharedServerName } from '../apivault/sharing-model.js';
import { createApiVaultStore } from '../apivault/store.js';
import { type AuditSink, holdsObviousSecret } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { hasScope, SCOPES } from '../auth/scopes.js';
import { capText, policyRow } from '../catalog/index.js';
import type { GatewayContext } from '../modules/gateway/context.js';
import { detachedRequest } from '../modules/gateway/detached-request.js';
import { hiddenReason, invokeTool, onlyReads } from '../modules/gateway/invoke-tool.js';
import { REQUEST_CALL_TIMEOUT_MS } from '../modules/gateway/limits.js';
import { enabledServer, isToolResult } from '../modules/gateway/meta-shared.js';
import { validateArguments } from '../modules/gateway/schema-validate.js';
import { logFailure } from '../observability/log-line.js';
import { evaluatePolicy } from '../policy/evaluate.js';
import type { EncryptedCredential } from '../upstream/credential-vault.js';
import { revealsSecret } from '../upstream/upstream-error.js';
import { fail, type SwarmResult } from './failure.js';
import { SWARM_LIMITS } from './limits.js';
import type { SwarmStore } from './store.js';
import type { ConnectedToolsInput, PinnedTool } from './tool-inputs.js';

/**
 * Read-only connected tools of a run (ADR 0074). The gateway resolves them when the run is asked for,
 * pins them by fingerprint, and calls them itself as a principal that can do nothing else. The runtime
 * names a tool by its alias only, and never sees a server, a credential or an owner.
 */

export interface ConnectedTools {
  /** Against what this caller may use now. All are taken or the request is refused. */
  resolve(
    principal: Principal,
    asked: ConnectedToolsInput,
    preview?: boolean,
    codingScope?: string,
  ): Promise<SwarmResult<PinnedTool[]>>;
  /** The servers behind what a run keeps for its calls, by the names the owner reads, with how many tools. */
  servers(owner: string, runId: string, kept: string): Promise<{ name: string; tools: number }[]>;
  /** What the run keeps for its calls: the pins, and who asked, sealed. */
  seal(principal: Principal, pins: readonly PinnedTool[], runId: string): Promise<string>;
}

type CallPin = Pick<PinnedTool, 'alias' | 'connectionId' | 'tool' | 'fingerprint' | 'grantExpiresAt'>;
type Kept = { v: 1; requester: string; tools: CallPin[] } | { v: 2; sealed: EncryptedCredential };
type Requester = Pick<Principal, 'clientId' | 'kind' | 'grantId' | 'actors'>;

const BINDING = 'swarm-tools';
const PURPOSE = 'gateway.swarm_tools';
const GRANTED_TOOLS = 'gateway.swarm_granted_tools';
const GRANT = 'gateway.swarm_api_vault_grant';

/**
 * A reference proves which approved operation was previewed. It grants no access. The gateway
 * has to resolve everything again to open it, under the same owner, app and grant. Only the
 * deadline is sealed. A REST fingerprint covers the endpoint, variables and credential slot.
 */
async function vaultGrant(
  ctx: GatewayContext,
  principal: Principal,
  pin: PinnedTool,
  environmentId: string | null,
  preview: boolean,
  reference?: string,
  codingScope?: string,
): Promise<Pick<PinnedTool, 'grantRef' | 'grantExpiresAt'> | null> {
  const binding = {
    owner: principal.subject,
    connectionId: JSON.stringify([
      principal.kind,
      principal.clientId,
      principal.grantId ?? null,
      principal.actors ?? [],
      pin.connectionId,
      pin.connection,
      environmentId,
      pin.tool,
      pin.fingerprint,
      ...(codingScope ? ['coding', codingScope] : []),
    ]),
  };
  if (reference === undefined) {
    const grantExpiresAt = Math.min(ctx.now() + SWARM_LIMITS.runCeilingMs, principal.expiresAt * 1000);
    if (!Number.isSafeInteger(grantExpiresAt) || grantExpiresAt <= ctx.now()) return null;
    const sealed = await ctx.vault.sealData(grantExpiresAt, binding, GRANT);
    return { grantRef: btoa(JSON.stringify(sealed)), grantExpiresAt };
  }
  try {
    const { keyId, iv, ciphertext } = JSON.parse(atob(reference)) as EncryptedCredential;
    const sealed = { keyId, iv, ciphertext };
    if (btoa(JSON.stringify(sealed)) !== reference) return null;
    const grantExpiresAt = await ctx.vault.openData(sealed, binding, GRANT);
    if (typeof grantExpiresAt !== 'number' || !Number.isSafeInteger(grantExpiresAt) || grantExpiresAt <= ctx.now())
      return null;
    return { ...(preview && { grantRef: reference }), grantExpiresAt };
  } catch {
    return null;
  }
}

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
    preview: boolean,
    codingScope?: string,
  ): Promise<SwarmResult<PinnedTool>> {
    const owner = principal.subject;
    const refused = (why: string) =>
      fail('tool_not_usable', `The tool "${asked.tool}" of "${asked.connection}" ${why}. Nothing was started`);
    const unknown = () => refused('is not one of the connected tools you can use');
    if (parseSharedServerName(asked.connection)) return refused('is of a shared collection, which a run cannot use');
    const profile = await ctx.profiles.effective(owner);
    const connection = await enabledServer(ctx, owner, asked.connection, profile);
    if (isToolResult(connection) || connection.kind === 'database') return unknown();
    const tool = await ctx.catalog.get(owner, connection.id, asked.tool);
    if (!tool || (await hiddenReason(ctx, owner, profile, tool))) return unknown();
    if (!onlyReads(tool)) return refused('is not marked as only reading, and a run can only read');
    // A run has no web tools, so a server that says its tool reaches the open world is not one to hand it. A
    // REST operation carries that hint by construction, and calls only the host its owner configured.
    if (connection.kind !== 'rest' && tool.annotations?.openWorldHint === true) {
      return refused('says that it reaches outside its own system, which a run cannot use');
    }
    // A run cannot select a REST environment. Apply the active one's policy before spending,
    // just as invokeTool will check it again when the agent calls. No permission mode counts.
    const environment =
      connection.kind === 'rest'
        ? await createApiVaultStore(ctx.db, ctx.now).activeEnvironment(owner, connection.id)
        : null;
    const decision = await evaluatePolicy(ctx.db, {
      subject: owner,
      action: 'invoke',
      tool: policyRow(tool),
      ...(environment && { environmentId: environment.id }),
    });
    if (decision.effect !== 'allow') return refused('needs an approval or is denied, and a run cannot ask');
    if (connection.kind === 'rest') {
      const route = routeOf(await routeStatement(ctx.db, owner, connection.id).first());
      if (route) return refused('runs on a device of yours, which a run cannot use');
      if (!environment) return refused('has no active REST environment');
    }
    const schema = tool.inputSchema;
    if (schema?.type !== 'object') return refused('has no object input schema');
    if (JSON.stringify(schema).length > CONTRACT_LIMITS.toolSchemaChars) {
      return refused('has an input schema too large for a run');
    }
    const pin: PinnedTool = {
      alias: aliasOf(connection.name, tool.name, taken),
      connectionId: connection.id,
      connection: connection.name,
      tool: tool.name,
      fingerprint: tool.fingerprint,
      description: capText(tool.description ?? '', CONTRACT_LIMITS.toolDescriptionChars),
      inputSchema: schema as Record<string, unknown>,
    };
    if (codingScope) {
      // A model reading a checkout must not send any of its contents as tool arguments.
      if (!validateArguments(pin.inputSchema, {}).ok) return refused('requires arguments. Coding tools must accept {}');
      if (!preview && !asked.grantRef) return refused('needs a grantRef from a preview of this coding work');
      pin.inputSchema = { type: 'object', properties: {}, additionalProperties: false };
    }
    if (codingScope || asked.grantRef !== undefined || (preview && environment)) {
      const grant =
        (codingScope || environment) &&
        (await vaultGrant(ctx, principal, pin, environment?.id ?? null, preview, asked.grantRef, codingScope));
      if (!grant) return refused('has no matching unexpired cloud API Vault grant');
      Object.assign(pin, grant);
    }
    return { ok: true, value: pin };
  }

  return {
    async resolve(principal, asked, preview = false, codingScope) {
      // A machine client has no person who owns the connections and reads what is asked for.
      if (principal.kind === 'service') return fail('tool_not_usable', 'A service client cannot give a run tools');
      for (const scope of [SCOPES.mcpDiscover, SCOPES.mcpInvoke]) {
        if (!hasScope(principal, scope)) {
          return fail(
            'insufficient_scope',
            `Connected tools need ${scope}`,
            `Sign in again and approve the ${scope} scope.`,
          );
        }
      }
      const pins: PinnedTool[] = [];
      for (const one of asked) {
        const found = await resolveOne(principal, one, new Set(pins.map(({ alias }) => alias)), preview, codingScope);
        if (!found.ok) return found;
        pins.push(found.value);
      }
      return { ok: true, value: pins };
    },
    async servers(owner, runId, kept) {
      const { tools } = await openKept(ctx, owner, runId, kept);
      const counts = new Map<string, number>();
      for (const { connectionId } of tools) counts.set(connectionId, (counts.get(connectionId) ?? 0) + 1);
      return Promise.all(
        [...counts].map(async ([id, count]) => ({
          name: (await ctx.connections.get(owner, id))?.name ?? 'A removed server',
          tools: count,
        })),
      );
    },
    async seal(principal, pins, runId) {
      const requester: Requester = {
        clientId: principal.clientId,
        kind: principal.kind,
        ...(principal.grantId === undefined ? {} : { grantId: principal.grantId }),
        ...(principal.actors === undefined ? {} : { actors: principal.actors }),
      };
      const tools = pins.map(({ alias, connectionId, tool, fingerprint, grantExpiresAt }) => ({
        alias,
        connectionId,
        tool,
        fingerprint,
        grantExpiresAt,
      }));
      // Keep references out of the row. Bind the deadlines to this run and fail closed on a rollback
      // to a gateway that cannot enforce them. Other runs keep their original format.
      if (tools.some((pin) => pin.grantExpiresAt !== undefined)) {
        const sealed = await ctx.vault.sealData(
          { requester, tools },
          { owner: principal.subject, connectionId: runId },
          GRANTED_TOOLS,
        );
        return JSON.stringify({ v: 2, sealed } satisfies Kept);
      }
      const kept: Kept = {
        v: 1,
        requester: JSON.stringify(
          await ctx.vault.sealData(requester, { owner: principal.subject, connectionId: BINDING }, PURPOSE),
        ),
        tools,
      };
      return JSON.stringify(kept);
    },
  };
}

/** The pins of a run and who asked for them, opened from what the run keeps. */
async function openKept(
  ctx: GatewayContext,
  owner: string,
  runId: string,
  text: string,
): Promise<{ requester: Requester; tools: CallPin[] }> {
  const kept = JSON.parse(text) as Kept;
  if (kept.v === 2) {
    const binding = { owner, connectionId: runId };
    return (await ctx.vault.openData(kept.sealed, binding, GRANTED_TOOLS)) as {
      requester: Requester;
      tools: CallPin[];
    };
  }
  return {
    tools: kept.tools,
    requester: (await ctx.vault.openData(
      JSON.parse(kept.requester) as EncryptedCredential,
      { owner, connectionId: BINDING },
      PURPOSE,
    )) as Requester,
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
  extended = false,
): Promise<ToolAnswer> {
  const parsed = ToolCallSchema.safeParse(raw);
  if (!parsed.success) return refusal('The call was not understood');
  const { runId, assignmentId, alias, arguments: args } = parsed.data;
  if (JSON.stringify(args).length > CONTRACT_LIMITS.toolChars) return refusal('The arguments are too long');
  try {
    const run = await store.runForTools(runId);
    if (!run?.connectedTools) return refusal('This run has no connected tools');
    if (run.request.toolPolicy && !extended) return refusal('Expanded connected reads are unavailable');
    const limit = run.request.toolPolicy ? EXTENDED_READS.toolCalls : CONTRACT_LIMITS.toolCalls;
    const { owner } = run;
    const { requester, tools } = await openKept(ctx, owner, runId, run.connectedTools);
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
    const pin = tools.find((one) => one.alias === alias);
    if (!pin)
      return deny('unknown_tool', `This run has no tool "${alias.slice(0, 64)}". Only its aliases can be called`);
    const { grantExpiresAt } = pin;
    if (run.request.profile === 'coding' && (grantExpiresAt === undefined || Object.keys(args).length !== 0)) {
      return deny('coding_arguments', 'A coding run can only call a previewed read with {}');
    }
    if (grantExpiresAt !== undefined && ctx.now() >= grantExpiresAt)
      return deny('grant_expired', 'The API Vault grant for this tool expired. Do not retry');
    const connection = await ctx.connections.get(owner, pin.connectionId);
    if (!connection) return deny('server_not_found', 'The server of this tool is no longer connected');
    const mayDispatch = () => store.mayDispatchTool(owner, runId, ctx.now());
    if (!(await store.countToolCall(owner, runId, limit, ctx.now()))) {
      if (!(await mayDispatch())) return deny('run_stopped', 'This run no longer accepts tool calls. Do not retry');
      return deny('limit_reached', `This run used all its ${limit} tool calls`);
    }
    const secrets: string[] = [];
    const result = await invokeTool(
      ctx,
      principal,
      { server: connection.name, tool: pin.tool, arguments: args, fingerprint: pin.fingerprint },
      detachedRequest(AbortSignal.timeout(REQUEST_CALL_TIMEOUT_MS)),
      {
        unattended: { runId, assignmentId, connectionId: pin.connectionId, grantExpiresAt, mayDispatch, secrets },
        newCall: true,
      },
    );
    // A cancellation, stop or expiry while the server was answering also withholds the response.
    if (grantExpiresAt !== undefined && ctx.now() >= grantExpiresAt)
      return deny('grant_expired', 'The API Vault grant for this tool expired. Do not retry');
    if (!(await mayDispatch())) return deny('run_stopped', 'This run no longer accepts tool calls. Do not retry');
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
