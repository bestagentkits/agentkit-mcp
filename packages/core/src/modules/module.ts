import type { McpServer } from '@modelcontextprotocol/server';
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
  /** Register MCP tools for one request's server. `principal` is undefined for anonymous calls. */
  registerTools?(server: McpServer, services: ModuleServices, principal: Principal | undefined): void;
  /** Mount HTTP routes (REST management API) under the gateway app. */
  registerRoutes?(app: Hono, services: ModuleServices): void;
}
