import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';

/**
 * Whether `principal` may not see diagnostics artifacts (export and share snapshots hold audit
 * records): only a person signed in directly with `observability:read` sees them, as on the
 * observability API. Everyone else gets "not found" and never sees them listed.
 */
export function hidesDiagnostics(principal: Principal): boolean {
  return !(principal.kind === 'user' && hasScope(principal, SCOPES.observabilityRead));
}

/** Whether `record` is a diagnostics artifact `principal` may not see. */
export function hiddenDiagnostics(principal: Principal, record: { origin: string }): boolean {
  return record.origin === 'diagnostics' && hidesDiagnostics(principal);
}
