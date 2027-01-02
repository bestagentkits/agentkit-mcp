import type {
  CallToolResult,
  CompleteRequest,
  CompleteResult,
  GetPromptResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  McpServer,
  ReadResourceResult,
  ServerContext,
  Tool,
} from '@modelcontextprotocol/server';
import type { Hono } from 'hono';
import type { ArtifactStorage } from '../artifacts/storage.js';
import type { AuditSink } from '../audit/audit.js';
import type { Scope } from '../auth/scopes.js';
import type { Principal } from '../auth/verifier.js';
import type { GatewayConfig } from '../config.js';
import type { TraceStore } from '../observability/trace-store.js';
import type { ModuleExtensionDeps } from '../protocol/extensions.js';
import type { KitSkills } from '../skills/kit-skills.js';
import type { SkillLibrary } from '../skills/skill-library.js';
import type { SkillProvider } from '../skills/skill-provider.js';
import type { UploadedSkills } from '../skills/uploaded-skills.js';
import type { SqlDatabase } from '../store/sql.js';
import type { OtlpExporter } from '../telemetry/otlp-exporter.js';

/** Shared services a module receives. `db` is present only when the runtime binds a database. */
export interface ModuleServices {
  config: GatewayConfig;
  db: SqlDatabase | undefined;
  audit: AuditSink;
  /**
   * Authenticate a module HTTP route: checks the Origin and the bearer token (always required,
   * whatever AUTH_MODE says) and returns the principal, or the 401/403/503 Response to send.
   * Scope checks stay with the route.
   */
  authenticate(request: Request): Promise<Principal | Response>;
  /**
   * Object storage for artifacts (an R2 bucket on Workers, a directory on Node). Absent when the
   * runtime binds none, which leaves the artifact feature unavailable whatever `ARTIFACTS_ENABLED` says.
   */
  artifactStorage?: ArtifactStorage | undefined;
  /**
   * Each owner's installed SkillX skills (`SKILL_LIBRARY_ENABLED`). Absent when the library is off or
   * the runtime binds no database; its management routes then answer 404 `skill_library_unavailable`.
   */
  skillLibrary?: SkillLibrary | undefined;
  /** The owner's uploaded skills (ADR 0092); bound together with {@link skillLibrary}. */
  uploadedSkills?: UploadedSkills | undefined;
  skillxFetch?: (input: string, init: RequestInit) => Promise<Response>;
  /**
   * Each person's synced paid AgentKit kit skills (`KIT_SKILLS_ENABLED`). Absent when off; the kit
   * routes then answer 404 `kit_skills_unavailable`.
   */
  kitSkills?: KitSkills | undefined;
  /**
   * Every skill this instance serves (its own skills, then each owner's library), behind the same
   * `skills:read` check as the native methods and compatibility tools. Unified capability discovery
   * reads skills through it; a module never bypasses its per-caller filtering.
   */
  skills?: SkillProvider | undefined;
  /**
   * Local request trace storage for the Trace Explorer, present with `OBSERVABILITY_ENABLED` and a
   * database; the observability status reports its per-process counts.
   */
  traceStore?: TraceStore | undefined;
  /**
   * The OTLP exporter, present when the operator configured at least one signal; the observability
   * status reports its per-process health.
   */
  telemetry?: OtlpExporter | undefined;
  /**
   * Ends at once the work every enabled module still runs for `owner`, after the owner stopped all
   * agents ({@link GatewayModule.endStoppedWork}). Never throws.
   */
  endStoppedWork?: ((owner: string) => Promise<void>) | undefined;
}

/** One module's tools that a listing leaves out. */
export interface UnlistedGroup {
  module: string;
  tools: readonly string[];
}

/**
 * Tools a module lists and serves per request in addition to the ones it registers statically, for
 * a tool set that depends on stored state (the gateway's directly exposed upstream tools). Both
 * methods receive `reserved`, the statically registered names, which a dynamic tool never shadows.
 */
export interface DynamicToolSource {
  /** Definitions appended to `tools/list`; `request` is the listing request, when there is one. */
  list(reserved: ReadonlySet<string>, request?: ServerContext): Promise<Tool[]>;
  /**
   * Serve a `tools/call` for a name no static tool has. Resolves undefined when the name is not one
   * of this source's tools, so the SDK answers it as an unknown tool.
   */
  call(
    name: string,
    args: Record<string, unknown>,
    request: ServerContext,
    reserved: ReadonlySet<string>,
  ): Promise<CallToolResult | undefined>;
}

/**
 * Resources, resource templates, prompts and argument completions a module serves per request, next
 * to the skills resources. Each list takes the source's own opaque cursor. `readResource`,
 * `getPrompt` and `complete` resolve undefined for an item that is not this source's (without I/O
 * where the URI or name already tells), so the next source or the SDK answers it; refusals throw a
 * JSON-RPC `ProtocolError`.
 */
export interface DynamicContentSource {
  listResources(cursor: string | undefined): Promise<ListResourcesResult>;
  listResourceTemplates(cursor: string | undefined): Promise<ListResourceTemplatesResult>;
  readResource(uri: string, request: ServerContext): Promise<ReadResourceResult | undefined>;
  listPrompts(cursor: string | undefined): Promise<ListPromptsResult>;
  getPrompt(
    name: string,
    args: Record<string, string> | undefined,
    request: ServerContext,
  ): Promise<GetPromptResult | undefined>;
  complete(params: CompleteRequest['params'], request: ServerContext): Promise<CompleteResult | undefined>;
}

/** Per-owner change counters; a counter that moves means that list may have changed. */
export interface CatalogRevision {
  tools: number;
  prompts: number;
  resources: number;
}

/**
 * Where a `subscriptions/listen` stream learns that a principal's lists may have changed. Each
 * `revision()` call is one storage read; the caller compares successive values.
 */
export interface ChangeFeed {
  revision(): Promise<CatalogRevision>;
  /**
   * Admit one new listen stream before it opens, for example by charging the owner's rate limit so
   * streams stay bounded across runtime instances. Reports the storage queries it made. Absent means
   * every stream is admitted at no cost. Throws when storage fails, which refuses the stream.
   */
  admit?(): Promise<ListenAdmission>;
  /** Storage queries {@link admit} makes, known before it runs. Absent means none. */
  readonly admitQueries?: number;
}

/** Whether a listen stream may open, and the storage queries deciding that cost. */
export type ListenAdmission =
  | { ok: true; queries: number }
  | {
      ok: false;
      queries: number;
      /** Whole seconds until a stream can open. */
      retryAfter: number;
    };

/** What a scope challenge resolver sees of one request. */
export interface ScopeChallengeContext {
  request: { method: string; params?: Record<string, unknown> | undefined };
  authInfo?: { scopes: readonly string[] } | undefined;
}

/** The MCP authorization scope challenge (HTTP 403 `insufficient_scope`) for one request. */
export interface ScopeChallenge {
  scopes: [string, ...string[]];
  errorDescription: string;
}

/**
 * An optional, independently enabled capability (for example the MCP-over-MCP gateway). The
 * skills subsystem is not a module: it works with every module disabled or failing.
 */
export interface GatewayModule {
  id: string;
  /** One line for server_info. */
  description: string;
  /** Every scope this module can enforce; see {@link GatewayModule.scopesFor}. */
  scopes: readonly Scope[];
  /**
   * The scopes it enforces under this configuration (a subset of `scopes`), when a feature flag
   * turns some off; advertised in protected resource metadata and capabilities while enabled.
   * Defaults to `scopes`.
   */
  scopesFor?(config: GatewayConfig): readonly Scope[];
  /**
   * Whether a service principal (OAuth client credentials) may use this module. Off unless a module
   * opts in: for a service principal, a module without it registers no tools, content or scope
   * challenges, and its HTTP routes answer 403. A module that acts on a person's data (their
   * account, contributions or listings) never opts in.
   */
  servicePrincipals?: boolean;
  /**
   * Whether an enterprise principal (an Enterprise-Managed Authorization access token) may use this
   * module. Off unless a module opts in, with the same effect as `servicePrincipals`. A module that
   * reaches a first-party API through a delegated AgentKit token exchange never opts in: an EMA
   * access token is not an AgentKit token and cannot be exchanged.
   */
  enterprisePrincipals?: boolean;
  /**
   * For the module that serves Enterprise-Managed Authorization: where its entitlement decision
   * comes from (the organization registry by default, or a deployment's hook). Shown in the
   * capability registry while `EMA_ENABLED` is on.
   */
  enterpriseEntitlement?: 'organization-registry' | 'deployment-hook';
  /** Whether the module can run here, e.g. it needs a database. A reason is shown when not. */
  available(services: ModuleServices): { ok: true } | { ok: false; reason: string };
  /**
   * Register MCP tools for one request's server. `principal` is undefined for anonymous calls. Must
   * be synchronous, do no I/O, have no side effects and not throw: besides every request, it runs at
   * app construction with synthetic principals so the capability registry can list the module's
   * tools (a module that throws there is listed without tools). Defer real work to the tool callbacks.
   */
  registerTools?(server: McpServer, services: ModuleServices, principal: Principal | undefined): void;
  /**
   * What this module's tools are about, in a few words ("SSH hosts"), shown in the description of
   * `mcp_search_tools` so an agent knows what it can search for. Defaults to the module's id.
   */
  area?: string;
  /**
   * The few registered tools every person's `tools/list` holds. Every other tool of the module stays
   * callable by name and is found with `mcp_search_tools` (ADR 0091). Most modules name none: a tool
   * belongs here only when nearly every task needs it or a host has to fill its arguments itself.
   */
  coreTools?: readonly string[];
  /**
   * For the module that serves search and calls: whether this principal's `tools/list` holds every
   * tool rather than the core, or undefined for a principal that is always listed every tool. Must
   * not do I/O itself; the returned function reads the state, once per request.
   */
  listsEveryTool?(services: ModuleServices, principal: Principal | undefined): (() => Promise<boolean>) | undefined;
  /** Per-request dynamic tools for this principal, or undefined for none. Must not do I/O itself. */
  dynamicTools?(services: ModuleServices, principal: Principal | undefined): DynamicToolSource | undefined;
  /**
   * Per-request resources, prompts and completions. Returned for every principal while the module is
   * enabled, so the server advertises the same capabilities to every caller; the source applies the
   * scope rules itself. Must not do I/O itself.
   */
  dynamicContent?(services: ModuleServices, principal: Principal | undefined): DynamicContentSource | undefined;
  /**
   * The change feed behind `subscriptions/listen` for this principal, or undefined when the module
   * serves the principal nothing that changes while the instance runs. Its presence is what makes
   * the server advertise `listChanged` on the 2026 era. Must not do I/O itself.
   */
  changeFeed?(services: ModuleServices, principal: Principal | undefined): ChangeFeed | undefined;
  /**
   * The HTTP scope challenge for a request this module serves and the caller's token lacks a scope
   * for, answered before dispatch so a host can ask the user to approve it. Undefined otherwise,
   * including for anonymous callers.
   */
  scopeChallenge?(context: ScopeChallengeContext): ScopeChallenge | undefined;
  /**
   * What this module gives the extension registry's adapters for one request's server (see
   * `attachExtensions`); an optional extension is served only when its dependency is present. Must
   * not do I/O itself.
   */
  extensionDeps?(services: ModuleServices, principal: Principal | undefined): ModuleExtensionDeps;
  /**
   * Mount HTTP routes (REST management API) under the gateway app, at paths that start with
   * MODULE_ROUTE_PREFIX. The database schema is ready before those routes run; if it cannot be
   * prepared they answer 503 and skills keep working.
   */
  registerRoutes?(app: Hono, services: ModuleServices): void;
  /**
   * The owner stopped every agent (ADR 0061) and the database says so already: end now what this
   * module still runs elsewhere for them, which its schedule would otherwise end later.
   */
  endStoppedWork?(services: ModuleServices, owner: string): Promise<void>;
  /**
   * Charge one management change that happens outside the module's own routes (a web console
   * sign-in) to the module's management rate limit for `principal`, auditing the first refusal per
   * window as `action`. Answers whether it may proceed and, when not, when to retry. Runs after the
   * schema is ready.
   */
  chargeManagementChange?(
    services: ModuleServices,
    principal: Principal,
    action: string,
  ): Promise<ManagementChargeDecision>;
}

/** Whether a management change may proceed under the module's rate limit. */
export type ManagementChargeDecision =
  | { ok: true }
  | {
      ok: false;
      /** Whole seconds (at least 1) until the change can succeed. */
      retryAfter: number;
      /** What was limited, gateway-written. */
      message: string;
    };

/**
 * Whether `module` serves `principal`. Anonymous callers and people are decided by the module's own
 * scope rules; a service principal only reaches modules that opt in with `servicePrincipals`, and an
 * enterprise principal only those that opt in with `enterprisePrincipals`.
 */
export function moduleServes(module: GatewayModule, principal: Principal | undefined): boolean {
  if (principal?.kind === 'service') return module.servicePrincipals === true;
  if (principal?.kind === 'enterprise') return module.enterprisePrincipals === true;
  return true;
}

/** Path prefix every module route lives under; the storage guard covers exactly these paths. */
export const MODULE_ROUTE_PREFIX = '/api/v1/';

/** The scopes `module` enforces under `config`. */
export function enforcedScopes(module: GatewayModule, config: GatewayConfig): readonly Scope[] {
  return module.scopesFor ? module.scopesFor(config) : module.scopes;
}
