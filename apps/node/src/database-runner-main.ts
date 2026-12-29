import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { createDatabaseRunner } from './database-runner/index.js';

// A separate process and secret mount. Do not give the runner access to the gateway keyring.
try {
  const path = process.env.DATABASE_RUNNER_CONFIG;
  const port = Number(process.env.PORT ?? 8790);
  if (!path || !Number.isSafeInteger(port) || port < (process.send ? 0 : 1) || port > 65535) throw new Error();
  const handle = createDatabaseRunner(JSON.parse(readFileSync(path, 'utf8')));
  const server = serve(
    {
      fetch: handle,
      hostname: process.env.DATABASE_RUNNER_HOST ?? '127.0.0.1',
      port,
      overrideGlobalObjects: false,
    },
    (info) => process.send?.({ port: info.port }),
  );
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch {
  console.error('Cannot start database runner. Check DATABASE_RUNNER_CONFIG and PORT.');
  process.exit(1);
}
