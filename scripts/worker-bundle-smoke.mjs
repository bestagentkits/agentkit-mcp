// Starts the bundled Worker in local workerd and waits for its handler to answer `/healthz`, so code that Workers refuses
// at startup (random values, timers or I/O in global scope, including in a dependency's worker
// build) fails here instead of at upload. Usage: node scripts/worker-bundle-smoke.mjs <bundle-dir>
// where <bundle-dir> holds the `wrangler deploy --dry-run --env staging --outdir` output.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const bundleDir = process.argv[2];
if (!bundleDir) {
  console.error('Usage: node scripts/worker-bundle-smoke.mjs <bundle-dir>');
  process.exit(2);
}
// The bundle is named after the Worker's `main` module.
const workerDir = resolve(import.meta.dirname, '..', 'apps', 'worker');
const main = /"main"\s*:\s*"([^"]+)"/.exec(readFileSync(join(workerDir, 'wrangler.jsonc'), 'utf8'))?.[1];
const entry = resolve(bundleDir, `${basename(main ?? 'index', '.ts')}.js`);
if (!existsSync(entry)) {
  console.error(`No bundled Worker at ${entry}; run wrangler deploy --dry-run --outdir first`);
  process.exit(2);
}

const port = Number(process.env.WORKER_SMOKE_PORT ?? 8799);
const timeoutMs = Number(process.env.WORKER_SMOKE_TIMEOUT_MS ?? 90_000);
const child = spawn(
  'pnpm',
  [
    'exec',
    'wrangler',
    'dev',
    entry,
    '--no-bundle',
    '--env',
    'staging',
    '--local',
    '--port',
    String(port),
    '--ip',
    '127.0.0.1',
  ],
  { cwd: workerDir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' }, detached: true },
);
let output = '';
child.stdout.on('data', (chunk) => {
  output += chunk;
});
child.stderr.on('data', (chunk) => {
  output += chunk;
});
let exited = false;
child.on('exit', () => {
  exited = true;
});

function stop() {
  if (exited) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
}

const deadline = Date.now() + timeoutMs;
let ok = false;
while (Date.now() < deadline && !exited) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    // 200, or the Worker's own 503 for a gateway without its secrets (as here, with no
    // deployment secrets): either way the module loaded and its fetch handler answered.
    const body = await response.text();
    if (response.status === 200 || (response.status === 503 && body.includes('"unavailable"'))) {
      ok = true;
      console.log(`/healthz answered ${response.status}`);
      break;
    }
  } catch {
    // Not listening yet.
  }
  await new Promise((done) => setTimeout(done, 1000));
}
stop();
if (!ok) {
  // wrangler's own output names the startup error (for example a disallowed global-scope call).
  console.error(output.split('\n').slice(-40).join('\n'));
  console.error(`The bundled Worker did not answer /healthz within ${timeoutMs} ms (${entry})`);
  process.exit(1);
}
console.log('The bundled Worker started in workerd and its fetch handler answered');
