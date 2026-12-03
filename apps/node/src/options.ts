/** Process-level settings of the Node adapter. Gateway settings go through the core `parseConfig`. */
export interface NodeServerOptions {
  /** TCP port; `0` picks a free one (tests). */
  port: number;
  /** Bind address. Loopback by default; containers set `0.0.0.0` and publish the port on loopback. */
  hostname: string;
  /** SQLite file holding gateway state, or `:memory:` for a throwaway instance. */
  databasePath: string;
}

export const DEFAULT_PORT = 8787;
export const DEFAULT_HOSTNAME = '127.0.0.1';
export const DEFAULT_DATABASE_PATH = './data/agentkit-mcp.db';

/**
 * Container runtimes often pass unset variables as empty strings (`FOO=`). Treat those as unset so
 * an empty optional variable never trips a validation meant for a real value.
 */
export function withoutEmptyValues(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ''));
}

export function parseNodeOptions(env: Record<string, string | undefined>): NodeServerOptions {
  const vars = withoutEmptyValues(env);
  return {
    port: parsePort(vars.PORT),
    hostname: vars.HOST?.trim() ?? DEFAULT_HOSTNAME,
    databasePath: vars.DATABASE_PATH?.trim() ?? DEFAULT_DATABASE_PATH,
  };
}

function parsePort(value: string | undefined): number {
  if (value === undefined) return DEFAULT_PORT;
  const port = Number(value.trim());
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535');
  }
  return port;
}
