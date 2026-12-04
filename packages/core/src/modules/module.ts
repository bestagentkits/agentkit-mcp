import type { CallToolResult, McpServer, ServerContext, Tool } from '@modelcontextprotocol/server';
import type { Hono } from 'hono';
import type { AuditSink } from '../audit/audit.js';
import type { Scope } from '../auth/scopes.js';
import type { Principal } from '../auth/verifier.js';
import type { GatewayConfig } from '../config.js';
import type { SqlDatabase } from '../store/sql.js';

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
}

/**
 * Tools a module lists and serves per request in addition to the ones it registers statically, for
 * a tool set that depends on stored state (the gateway's directly exposed upstream tools). Both
 * methods receive `reserved`, the statically registered names, which a dynamic tool never shadows.
 */
export interface DynamicToolSource {
  /** Definitions appended to `tools/list`. */
  list(reserved: ReadonlySet<string>): Promise<Tool[]>;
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
 * An optional, independently enabled capability (for example the MCP-over-MCP gateway). The
 * skills subsystem is not a module: it works with every module disabled or failing.
 */
export interface GatewayModule {
  id: string;
  /** One line for server_info. */
  description: string;
  /** Scopes this module enforces; advertised in protected resource metadata while enabled. */
  scopes: readonly Scope[];
  /** Whether the module can run here, e.g. it needs a database. A reason is shown when not. */
  available(services: ModuleServices): { ok: true } | { ok: false; reason: string };
  /**
   * Register MCP tools for one request's server. `principal` is undefined for anonymous calls. Must
   * be synchronous, do no I/O, have no side effects and not throw: besides every request, it runs at
   * app construction with synthetic principals so the capability registry can list the module's
   * tools (a module that throws there is listed without tools). Defer real work to the tool callbacks.
   */
  registerTools?(server: McpServer, services: ModuleServices, principal: Principal | undefined): void;
  /** Per-request dynamic tools for this principal, or undefined for none. Must not do I/O itself. */
  dynamicTools?(services: ModuleServices, principal: Principal | undefined): DynamicToolSource | undefined;
  /**
   * Mount HTTP routes (REST management API) under the gateway app, at paths that start with
   * MODULE_ROUTE_PREFIX. The database schema is ready before those routes run; if it cannot be
   * prepared they answer 503 and skills keep working.
   */
  registerRoutes?(app: Hono, services: ModuleServices): void;
}

/** Path prefix every module route lives under; the storage guard covers exactly these paths. */
export const MODULE_ROUTE_PREFIX = '/api/v1/';
