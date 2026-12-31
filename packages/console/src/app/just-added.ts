import type { ConnectionSetupResult } from '@agentkit-mcp/core/console-api';

/**
 * The answer to the add that just happened, handed once to the server's page it opens. Kept in
 * memory only: a reload shows the server as the gateway reports it.
 */
let added: ConnectionSetupResult | null = null;

export function noteAdded(result: ConnectionSetupResult): void {
  added = result;
}

export function takeAdded(id: string): ConnectionSetupResult | null {
  if (added?.connection.id !== id) return null;
  const result = added;
  added = null;
  return result;
}
