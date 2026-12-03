import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import worker, { type Env } from '../../apps/worker/src/index.js';
import { type AdapterFactory, defineConformanceSuite } from './conformance-suite.js';

/** The Worker fetch handler in-process, with `node:sqlite` standing in for the D1 binding. */
const startWorker: AdapterFactory = async (env) => {
  const db = openNodeSqlite();
  const { MCP_RESOURCE_URL = '', OAUTH_ISSUER = '', ...vars } = env;
  const bindings: Env = { ...vars, MCP_RESOURCE_URL, OAUTH_ISSUER, DB: db };
  return {
    fetch: (input, init) => worker.fetch(new Request(input, init), bindings),
    close: async () => db.close(),
  };
};

defineConformanceSuite('Worker adapter (fetch handler + node:sqlite)', startWorker);
