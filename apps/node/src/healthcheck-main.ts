import { probeHealth } from './healthcheck.js';

// Container HEALTHCHECK entry: exit 0 when /healthz answers 200.
probeHealth(process.env).then(
  (ok) => process.exit(ok ? 0 : 1),
  () => process.exit(1),
);
