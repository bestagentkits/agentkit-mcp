import type { Principal } from './verifier.js';

/**
 * OAuth scopes this gateway understands. A scope is advertised in protected resource metadata
 * only once the module that enforces it is enabled.
 */
export const SCOPES = {
  /** Read skills (native Skills over MCP and the compatibility tools). */
  skillsRead: 'skills:read',
  /** Search and inspect the caller's authorized upstream tool catalog. */
  mcpDiscover: 'mcp:discover',
  /** Invoke an authorized, enabled upstream tool. */
  mcpInvoke: 'mcp:invoke',
  /**
   * Manage upstream connections, tool enablement and approvals. Never a default scope. A token that
   * also holds `mcp:invoke` can only read the management API: separation of duties.
   */
  mcpManage: 'mcp:manage',
  /**
   * Read the caller's Build with AK listings, blocks, media and analytics through the
   * `build_with_ak` module. Exchanged for a Build with AK API token, never forwarded.
   */
  buildWithAkRead: 'build-with-ak:read',
  /** Create and change Build with AK listings, blocks and media, and submit a listing for review. */
  buildWithAkWrite: 'build-with-ak:write',
} as const;

export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

export function hasScope(principal: Principal | undefined, scope: Scope): principal is Principal {
  return principal?.scopes.includes(scope) === true;
}

/**
 * Thrown when an authenticated caller lacks the scope an operation needs. Anonymous callers never
 * raise it: what they may see is decided by `AUTH_MODE` and by each provider's public content.
 */
export class InsufficientScopeError extends Error {
  override name = 'InsufficientScopeError';
  readonly code = 'insufficient_scope';
  constructor(readonly scope: Scope) {
    super(`This operation requires the ${scope} scope`);
  }

  /** What the caller should do next. */
  get remediation(): string {
    return `Sign in again and approve the ${this.scope} scope.`;
  }
}
