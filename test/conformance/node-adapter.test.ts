import { startNodeServer } from '@agentkit-mcp/node';
import { type AdapterFactory, defineConformanceSuite, RESOURCE } from './conformance-suite.js';

const RESOURCE_ORIGIN = new URL(RESOURCE).origin;

/** The Node adapter over real HTTP: an in-process server on an ephemeral loopback port. */
const startNode: AdapterFactory = async (env) => {
  const server = await startNodeServer({
    ...env,
    AGENTKIT_MCP_HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_PATH: ':memory:',
  });
  return {
    fetch: (input, init) => {
      const url = new URL(input);
      if (url.origin !== RESOURCE_ORIGIN) throw new Error(`unexpected origin ${url.origin}`);
      return fetch(new URL(`${url.pathname}${url.search}`, server.url), init);
    },
    close: () => server.close(),
  };
};

defineConformanceSuite('Node adapter (HTTP)', startNode);
