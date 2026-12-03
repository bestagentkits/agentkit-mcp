import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  BUILTIN_SKILL_FILES,
  createGatewayApp,
  createStaticSkillProvider,
  type GatewayConfig,
  parseConfig,
} from '@agentkit-mcp/core';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { parseNodeOptions, withoutEmptyValues } from './options.js';

/** Fallback version when `APP_VERSION` is unset; matches the Worker adapter. */
export const VERSION = '0.0.0-development';

export interface NodeGateway {
  app: ReturnType<typeof createGatewayApp>;
  config: GatewayConfig;
  /** Closes the database. Call it only after the HTTP server stopped serving requests. */
  close(): void;
}

/**
 * The same gateway the Worker serves, wired to Node: configuration from the environment through the
 * core `parseConfig`, the built-in skills, and `node:sqlite` as the gateway store. Throws on invalid
 * configuration; error messages never echo secret values.
 */
export async function createNodeGateway(env: Record<string, string | undefined>): Promise<NodeGateway> {
  const vars = withoutEmptyValues(env);
  const config = parseConfig(vars, { version: VERSION });
  const { databasePath } = parseNodeOptions(vars);
  const skills = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
  const db = openNodeSqlite(databasePath);
  let app: NodeGateway['app'];
  try {
    app = createGatewayApp({ config, skills, db });
  } catch (error) {
    db.close();
    throw error;
  }
  return { app, config, close: () => db.close() };
}
