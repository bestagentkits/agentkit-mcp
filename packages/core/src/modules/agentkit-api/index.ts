import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { SCOPES, type Scope } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { toolEffect } from '../../policy/risk.js';
import {
  type AuditDetail,
  contextLoader,
  describeDelegationFailure,
  type FirstPartyApiContext,
  type FirstPartyApiModuleOptions,
  type FirstPartyApiTarget,
  withDelegation,
} from '../first-party-api/delegation.js';
import { firstPartyAvailability } from '../first-party-api/first-party-module.js';
import { failureResult, okResult } from '../first-party-api/tool-kit.js';
import type { GatewayModule, ScopeChallenge, ScopeChallengeContext } from '../module.js';
import { agentApiFailure } from './failures.js';
import { AGENTKIT_API_TOOLS, type AgentApiTool, annotationsOf, scopesFor } from './tools.js';

export type { FirstPartyApiModuleOptions as AgentkitApiModuleOptions } from '../first-party-api/delegation.js';

/** Every `agentkit_api_*` tool name, in registration order. */
export const AGENTKIT_API_TOOL_NAMES: readonly string[] = AGENTKIT_API_TOOLS.map((spec) => spec.name);
/** The scopes of each `agentkit_api_*` tool: it needs any one of them. */
export const AGENTKIT_API_TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  AGENTKIT_API_TOOLS.map((spec) => [spec.name, scopesFor(spec.access)]),
);

const TARGET: FirstPartyApiTarget = {
  moduleId: 'agentkit_api',
  label: 'AgentKit website API',
  audienceVariable: 'AGENTKIT_API_AUDIENCE',
  baseUrl: (config) => `${config.agentkitApiUrl}/api/v1/agent`,
  audience: (config) => config.agentkitApiAudience,
};

/** An operation id with an `admin` path word, for example `get.admin.users`. */
const ADMIN_OPERATION = /(^|\.)admin(\.|$)/;

/**
 * The scope a call still needs, or undefined when the caller holds enough. An admin operation (named
 * so by its id, or by `admin: true` when the id does not say) needs the admin scope, which is never
 * advertised, so this is how a person is asked for it. Any other call needs either scope of its kind.
 */
function missingScope(spec: AgentApiTool, args: Record<string, unknown>, held: readonly string[]): Scope | undefined {
  const [own, adminScope] = scopesFor(spec.access);
  const asAdmin =
    spec.stepsUp === true &&
    (args.admin === true || (typeof args.operationId === 'string' && ADMIN_OPERATION.test(args.operationId)));
  if (asAdmin) return held.includes(adminScope) ? undefined : adminScope;
  return held.includes(own) || held.includes(adminScope) ? undefined : own;
}

const requires = (scope: Scope) => `This operation requires the ${scope} scope`;

function scopeChallenge({ authInfo, request }: ScopeChallengeContext): ScopeChallenge | undefined {
  if (!authInfo || request.method !== 'tools/call') return undefined;
  const spec = AGENTKIT_API_TOOLS.find((tool) => tool.name === request.params?.name);
  if (!spec) return undefined;
  const args = request.params?.arguments;
  const scope = missingScope(spec, (args ?? {}) as Record<string, unknown>, authInfo.scopes);
  return scope ? { scopes: [scope], errorDescription: requires(scope) } : undefined;
}

function insufficientScope(scope: Scope): CallToolResult {
  return failureResult({
    code: 'insufficient_scope',
    message: requires(scope),
    remediation: `Sign in again and approve the ${scope} scope.`,
    extra: { scope },
  });
}

/**
 * List the tools the caller holds a scope for, read and write apart. Each call exchanges for exactly
 * the scopes of its kind the caller holds: a read never carries a write scope.
 */
function registerTools(server: McpServer, principal: Principal, load: () => FirstPartyApiContext): void {
  for (const spec of AGENTKIT_API_TOOLS) {
    const scopes = scopesFor(spec.access).filter((scope) => principal.scopes.includes(scope));
    if (scopes.length === 0) continue;
    const annotations = annotationsOf(spec);
    server.registerTool(
      spec.name,
      { title: spec.title, description: spec.description, inputSchema: spec.inputSchema, annotations },
      async (input: Record<string, unknown>, request: ServerContext): Promise<CallToolResult> => {
        const missing = missingScope(spec, input, principal.scopes);
        if (missing) return insufficientScope(missing);
        const refusal = spec.refuse?.(input);
        if (refusal) return failureResult(refusal);
        const ctx = load();
        const detail: AuditDetail = { effect: toolEffect(annotations) };
        const attached: Record<string, unknown> = {};
        let sent = false;
        try {
          const value = await withDelegation(
            ctx,
            principal,
            request,
            { target: spec.name, detail },
            scopes,
            (session) =>
              spec.run(
                {
                  call(apiRequest) {
                    sent = true;
                    return session.call(apiRequest);
                  },
                },
                input,
                {
                  held: principal.scopes,
                  note: (more) => Object.assign(detail, more),
                  attach: (fields) => Object.assign(attached, fields),
                },
              ),
          );
          return okResult(value);
        } catch (error) {
          const failure = agentApiFailure(describeDelegationFailure(error, ctx.target.label), {
            tool: spec.name,
            access: spec.access,
            sent,
            operationId: typeof input.operationId === 'string' ? input.operationId : '',
            held: principal.scopes,
          });
          return failureResult(failure, attached);
        }
      },
    );
  }
}

/**
 * The AgentKit website's whole API, as far as the signed-in account may use it, through five tools:
 * search, describe, read, write and the status of a change the person has to approve. Each call
 * exchanges the caller's AgentKit MCP token (RFC 8693) for a short-lived website API token. The
 * website keeps the catalogue, the role checks, the confirmations and the approvals. Needs the
 * gateway's token-exchange client and `AGENTKIT_API_AUDIENCE`.
 */
export function createAgentkitApiModule(options: FirstPartyApiModuleOptions = {}): GatewayModule {
  const load = contextLoader(TARGET, options);
  return {
    id: TARGET.moduleId,
    description:
      'AgentKit website: search, read and change what your account may on the website API; you approve money and privilege changes yourself',
    scopes: [SCOPES.siteRead, SCOPES.siteWrite, SCOPES.siteAdminRead, SCOPES.siteAdminWrite],
    available: (services) => firstPartyAvailability(TARGET, services),
    registerTools(server, services, principal) {
      if (principal) registerTools(server, principal, () => load(services));
    },
    scopeChallenge,
  };
}

/** The module with production defaults. */
export const agentkitApiModule: GatewayModule = createAgentkitApiModule();
