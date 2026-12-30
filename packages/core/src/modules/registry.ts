import { accountModule } from './account/index.js';
import { agentkitApiModule } from './agentkit-api/index.js';
import { buildWithAkModule } from './build-with-ak/index.js';
import { contributorModule } from './contributor/index.js';
import { gatewayModule } from './gateway/index.js';
import type { GatewayModule } from './module.js';
import { sshModule } from './ssh/index.js';
import { swarmModule } from './swarm/index.js';

/** Every module this build ships. A module runs only when listed in `MODULES` and available. */
export const DEFAULT_MODULES: readonly GatewayModule[] = [
  // Ahead of the gateway module, whose management API answers every other path under its prefix.
  sshModule,
  swarmModule,
  gatewayModule,
  buildWithAkModule,
  accountModule,
  contributorModule,
  agentkitApiModule,
];
