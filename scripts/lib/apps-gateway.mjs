// Shared fixture of the MCP Apps browser checks (`apps-host-smoke.mjs`, `apps-reference-host.mjs`): a
// throwaway loopback token issuer, a local Node gateway with MCP Apps on, and a 2026-07-28 client that
// declares the MCP Apps extension. Nothing here reads a real credential: every key and token is made at
// run time and never printed.
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export const APPS = 'io.modelcontextprotocol/ui';
export const APP_MIME = 'text/html;profile=mcp-app';
export const root = resolve(import.meta.dirname, '../..');
const entry = resolve(root, 'apps/node/dist/main.js');

/** Exits with status 2, the "prerequisite missing" code, unless the Node adapter build and Playwright are present. */
export function requirePrerequisites() {
  if (!existsSync(entry)) {
    console.error(`No Node build at ${entry}; run pnpm --filter @agentkit-mcp/node build first`);
    process.exit(2);
  }
  try {
    return createRequire(import.meta.url)('playwright').chromium;
  } catch {
    console.error('The playwright package is not installed; install it (with Chromium) to run this check');
    process.exit(2);
  }
}

/** Listens on an ephemeral loopback port and resolves with the server's base URL. */
export async function listen(server, host = '127.0.0.1') {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return `http://${host}:${server.address().port}`;
}

/** A throwaway ES256 issuer on loopback; its key never leaves this process. */
export async function startIssuer() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'smoke', alg: 'ES256', use: 'sig' };
  const server = createServer((request, response) => {
    if (request.url === '/jwks') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    response.writeHead(404).end();
  });
  const issuer = await listen(server);
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  /** An access token for `audience` with `scope`, for one person (`subject`) on one client. */
  function mint(audience, scope, { subject = 'smoke-person', clientId = 'smoke-host' } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64({ alg: 'ES256', typ: 'at+jwt', kid: 'smoke' });
    const payload = b64({
      iss: issuer,
      aud: audience,
      sub: subject,
      client_id: clientId,
      scope,
      iat: now,
      exp: now + 600,
      jti: randomUUID(),
    });
    const signature = sign('sha256', Buffer.from(`${header}.${payload}`), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return `${header}.${payload}.${signature.toString('base64url')}`;
  }
  return { issuer, mint, close: () => server.close() };
}

/** How long a stopping gateway may take to exit after SIGTERM before it is killed. */
const STOP_GRACE_MS = 5_000;

/**
 * Starts the built Node gateway on loopback with the gateway module, observability, artifacts and MCP
 * Apps on, an in-memory database and the given issuer; `env` adds or overrides variables. Resolves once
 * `/healthz` answers.
 */
export async function startGateway({ port, issuer, env = {} }) {
  const origin = `http://127.0.0.1:${port}`;
  const resource = `${origin}/mcp`;
  const artifactsDir = mkdtempSync(join(tmpdir(), 'akmcp-apps-smoke-'));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      AGENTKIT_MCP_HOST: '127.0.0.1',
      PORT: String(port),
      DATABASE_PATH: ':memory:',
      MCP_RESOURCE_URL: resource,
      OAUTH_ISSUER: issuer,
      OAUTH_JWKS_URL: `${issuer}/jwks`,
      AUTH_MODE: 'required',
      DEPLOY_ENV: 'smoke',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: JSON.stringify({ smoke: randomBytes(32).toString('base64') }),
      OBSERVABILITY_ENABLED: 'true',
      MCP_APPS_ENABLED: 'true',
      ARTIFACTS_ENABLED: 'true',
      ARTIFACTS_DIR: artifactsDir,
      ...env,
    },
  });
  // Registered at spawn, so an exit before `stop()` is never missed.
  const exited = new Promise((done) => child.once('exit', done));
  let log = '';
  child.stdout.on('data', (chunk) => {
    log += chunk;
  });
  child.stderr.on('data', (chunk) => {
    log += chunk;
  });
  /**
   * Stops the gateway and waits for it to exit (SIGTERM, then SIGKILL after `STOP_GRACE_MS`), and only
   * then removes its artifacts directory. Safe to call more than once; every call resolves together.
   */
  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        let timer;
        const graceful = await Promise.race([
          exited.then(() => true),
          new Promise((done) => {
            timer = setTimeout(() => done(false), STOP_GRACE_MS);
          }),
        ]);
        clearTimeout(timer);
        if (!graceful) {
          child.kill('SIGKILL');
          await exited;
        }
      }
      rmSync(artifactsDir, { recursive: true, force: true });
    })();
    return stopping;
  };
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error('The gateway exited during startup');
      try {
        if ((await fetch(`${origin}/healthz`)).ok) break;
      } catch {
        // Not listening yet.
      }
      if (Date.now() > deadline) throw new Error('The gateway did not answer /healthz within 30 s');
      await new Promise((done) => setTimeout(done, 250));
    }
  } catch (error) {
    await stop();
    throw new Error(`${error.message}\n${log.split('\n').slice(-20).join('\n')}`);
  }
  return { origin, resource, stop, tail: () => log.split('\n').slice(-20).join('\n') };
}

/** A 2026-07-28 MCP client that declares MCP Apps with the view MIME type, connected with `token`. */
export async function connectAppsClient(resource, token) {
  const client = new Client(
    { name: 'apps-host-smoke', version: '1.0.0' },
    { capabilities: { extensions: { [APPS]: { mimeTypes: [APP_MIME] } } }, versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

/** Polls `predicate` until it returns a truthy value, or throws after `ms`. */
export async function waitFor(predicate, what, ms = 10_000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

/** A pass/fail recorder that prints each passing check. */
export function checks() {
  const failures = [];
  const check = (condition, message) => {
    if (!condition) failures.push(message);
    else console.log(`ok  ${message}`);
  };
  return { failures, check };
}

/** The views no tool links (ADR 0024); the checks read them by these URIs, as a cached tool list would. */
export const UNLINKED_VIEWS = [
  'ui://agentkit-mcp/capabilities',
  'ui://agentkit-mcp/connections',
  'ui://agentkit-mcp/tool-review',
];

/** The width of a phone-sized chat column, and the most a result may open with there. */
export const VIEW_WIDTH = 390;
export const MAX_OPENING_HEIGHT = 120;
/** The most a result with a pinned pending approval may open with. */
export const MAX_PENDING_HEIGHT = 220;
/** The most any opened view may ask for. */
export const MAX_OPENED_HEIGHT = 520;

/**
 * Checks a rendered view's disclosure with the keyboard and leaves it open: the frame the host was
 * asked for is at most {@link MAX_OPENING_HEIGHT} px while closed ({@link MAX_PENDING_HEIGHT} with a
 * pending approval), grows on "Show details" to at most {@link MAX_OPENED_HEIGHT} px and shrinks back
 * on "Hide details". `height` reads the last
 * height the host received in `ui/notifications/size-changed`.
 */
export async function checkDisclosure({ uri, frame, height, check, pending = false }) {
  const toggle = frame.locator('button.toggle');
  const content = () => frame.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  const expanded = () => toggle.getAttribute('aria-expanded');
  await waitFor(async () => (await toggle.count()) === 1 && (await height()) === (await content()), `${uri} to open`);
  const closed = await height();
  check((await expanded()) === 'false', `${uri}: opens with its details closed`);
  const most = pending ? MAX_PENDING_HEIGHT : MAX_OPENING_HEIGHT;
  check(closed <= most, `${uri}: opens ${closed} px high (at most ${most}) at ${VIEW_WIDTH} px wide`);
  await toggle.focus();
  await toggle.press('Enter');
  const open = await waitFor(async () => {
    const value = await height();
    return value > closed && value === (await content()) ? value : 0;
  }, `${uri} to grow`);
  check((await expanded()) === 'true', `${uri}: "Show details" grows the frame from ${closed} to ${open} px`);
  check(open <= MAX_OPENED_HEIGHT, `${uri}: opens to ${open} px, at most ${MAX_OPENED_HEIGHT}`);
  await checkScrolling({ uri, frame, check });
  check(
    await frame.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    `${uri}: the opened view does not overflow sideways`,
  );
  await toggle.press('Enter');
  await waitFor(async () => (await height()) === closed, `${uri} to shrink`);
  check((await expanded()) === 'false', `${uri}: "Hide details" shrinks the frame back to ${closed} px`);
  await toggle.press('Enter');
  await waitFor(async () => (await height()) === open, `${uri} to open again`);
  return { closed, open };
}

/** The details are the only block that scrolls, and it is keyboard reachable and named once it does. */
export async function checkScrolling({ uri, frame, check }) {
  const { nested, overflows, tabIndex, role, name } = await frame.evaluate(() => {
    const panel = document.getElementById('ak-details');
    const scrolls = (node) => {
      const style = getComputedStyle(node);
      return (
        (/auto|scroll/.test(style.overflowY) && node.scrollHeight > node.clientHeight) ||
        (/auto|scroll/.test(style.overflowX) && node.scrollWidth > node.clientWidth)
      );
    };
    return {
      nested: [...panel.querySelectorAll('*')].filter(scrolls).length,
      // Wide tables can scroll sideways even when all rows fit. The view makes either axis keyboard accessible.
      overflows: panel.scrollHeight > panel.clientHeight || panel.scrollWidth > panel.clientWidth,
      tabIndex: panel.tabIndex,
      role: panel.getAttribute('role'),
      name: panel.getAttribute('aria-label'),
    };
  });
  check(nested === 0, `${uri}: nothing scrolls inside the details`);
  check(
    overflows ? tabIndex === 0 && role === 'region' && Boolean(name) : tabIndex === -1 && !role,
    `${uri}: the details ${overflows ? 'scroll as one named, focusable region' : 'add no tab stop'}`,
  );
}

/** Narrowing the frame rewraps the content, and the view reports the new height without a click. */
export async function checkRewrap({ uri, page, frame, height, check }) {
  const before = await height();
  const width = (value) =>
    page.evaluate((v) => {
      document.querySelector('iframe').style.width = `${v}px`;
    }, value);
  const content = () => frame.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  await width(240);
  const narrow = await waitFor(async () => {
    const value = await height();
    return value > before && value === (await content()) ? value : 0;
  }, `${uri} to report the rewrapped height`);
  await width(VIEW_WIDTH);
  await waitFor(async () => (await height()) === before, `${uri} to report the height at ${VIEW_WIDTH} px again`);
  check(true, `${uri}: a narrower frame reports ${narrow} px, and ${before} px again at ${VIEW_WIDTH} px`);
}
