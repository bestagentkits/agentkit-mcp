import { createRuntimeHandler, type SwarmRuntime } from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import type { GatewayConfig } from '../../src/config.js';
import { swarmRuntimeOverBinding, swarmRuntimeOverHttps } from '../../src/swarm/runtime-connection.js';
import { FINISH } from './swarm-harness.js';

const KEY = 'k'.repeat(32);
const config = (key = KEY) =>
  ({ swarmRuntimeKey: key, swarmRuntimeUrl: 'https://runtime.test' }) as unknown as GatewayConfig;

describe('connection to the Swarm runtime', () => {
  const connections = {
    'service binding': (handler: (request: Request) => Promise<Response>, key?: string) =>
      swarmRuntimeOverBinding(config(key), { fetch: handler }),
    'pinned HTTPS fetch': (handler: (request: Request) => Promise<Response>, key?: string) =>
      swarmRuntimeOverHttps(config(key), ((url: string, init: RequestInit) =>
        handler(new Request(url, init))) as unknown as typeof fetch),
  };
  for (const [name, connect] of Object.entries(connections)) {
    it(`reads a missing run through the ${name}, and is refused with another key`, async () => {
      const fake = createFakeRuntime({ sql: openNodeSyncSql(), script: () => FINISH });
      const handler = createRuntimeHandler({ key: KEY, runtime: (): SwarmRuntime => fake.runtime });
      const read = (runtime: SwarmRuntime) =>
        runtime
          .inspect(
            { as: 'client', principal: { owner: 'user-1', clientId: 'client-1', grantId: 'grant-1' } },
            `swr_${crypto.randomUUID()}`,
          )
          .then((answer) => (answer.ok ? 'answered' : answer.error.code));
      expect(await read(connect(handler))).toBe('not_found');
      expect(await read(connect(handler, 'x'.repeat(32)))).not.toBe('not_found');
    });
  }

  it('names the missing setting', () => {
    expect(() => swarmRuntimeOverBinding(config(), undefined)).toThrow('SWARM_RUNTIME service binding');
    expect(() => swarmRuntimeOverHttps({ ...config(), swarmRuntimeUrl: undefined }, fetch)).toThrow(
      'SWARM_RUNTIME_URL',
    );
  });
});
