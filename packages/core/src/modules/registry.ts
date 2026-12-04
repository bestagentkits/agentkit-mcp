import { accountModule } from './account/index.js';
import { buildWithAkModule } from './build-with-ak/index.js';
import { contributorModule } from './contributor/index.js';
import { gatewayModule } from './gateway/index.js';
import type { GatewayModule } from './module.js';

/** Every module this build ships. A module runs only when listed in `MODULES` and available. */
export const DEFAULT_MODULES: readonly GatewayModule[] = [
  gatewayModule,
  buildWithAkModule,
  accountModule,
  contributorModule,
];
