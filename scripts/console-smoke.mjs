#!/usr/bin/env node
// Browser smoke test of the web console against a local Node gateway: signs in with a locally minted
// token, opens every page, and fails on a Content-Security-Policy violation, a page error, or a
// missing landmark. It needs a built Node adapter (`pnpm --filter @agentkit-mcp/node build`) and the
// `playwright` package with Chromium already installed; it is not part of `pnpm test`.
// The Swarm pages run against a second gateway with scripted agents (console-smoke-swarm.mjs).
// Usage: node scripts/console-smoke.mjs   (CONSOLE_SMOKE_PORT picks the gateway port, default 8798; the
// Swarm gateway takes the next one. CONSOLE_SMOKE_SHOTS names a directory for Swarm screenshots)
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { consoleDatabaseFixture, smokeDatabases } from './console-smoke-databases.mjs';
import { smokeSwarm } from './console-smoke-swarm.mjs';

const root = resolve(import.meta.dirname, '..');
const entry = resolve(root, 'apps/node/dist/main.js');
if (!existsSync(entry)) {
  console.error(`No Node build at ${entry}; run pnpm --filter @agentkit-mcp/node build first`);
  process.exit(2);
}
let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('The playwright package is not installed; install it (with Chromium) to run this smoke test');
  process.exit(2);
}

const port = Number(process.env.CONSOLE_SMOKE_PORT ?? 8798);
const origin = `http://127.0.0.1:${port}`;
const resource = `${origin}/mcp`;

// A throwaway ES256 issuer on loopback; its key never leaves this process.
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'smoke', alg: 'ES256', use: 'sig' };
const issuerServer = createServer((request, response) => {
  if (request.url === '/jwks') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [jwk] }));
    return;
  }
  response.writeHead(404).end();
});
await new Promise((done) => issuerServer.listen(0, '127.0.0.1', done));
const issuer = `http://127.0.0.1:${issuerServer.address().port}`;

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
function mint(scope, subject = 'smoke-person', { client = 'smoke-client', audience = resource } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'ES256', typ: 'at+jwt', kid: 'smoke' });
  const payload = b64({
    iss: issuer,
    aud: audience,
    sub: subject,
    client_id: client,
    scope,
    iat: now,
    exp: now + 600,
    jti: randomUUID(),
  });
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${signature.toString('base64url')}`;
}

const databaseFixture = consoleDatabaseFixture();
const gateway = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    PATH: process.env.PATH,
    AGENTKIT_MCP_HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_PATH: ':memory:',
    DATABASE_SNAPSHOT_ROOT: databaseFixture.root,
    MCP_RESOURCE_URL: resource,
    OAUTH_ISSUER: issuer,
    OAUTH_JWKS_URL: `${issuer}/jwks`,
    AUTH_MODE: 'required',
    DEPLOY_ENV: 'smoke',
    MODULES: 'gateway',
    DATA_ENCRYPTION_KEYS: JSON.stringify({ smoke: randomBytes(32).toString('base64') }),
    OBSERVABILITY_ENABLED: 'true',
    CONSOLE_ENABLED: 'true',
    API_VAULT_ENABLED: 'true',
  },
});
let gatewayLog = '';
gateway.stdout.on('data', (chunk) => {
  gatewayLog += chunk;
});
gateway.stderr.on('data', (chunk) => {
  gatewayLog += chunk;
});

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
  else console.log(`ok  ${message}`);
};

let browser;
try {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (gateway.exitCode !== null) throw new Error('The gateway exited during startup');
    try {
      if ((await fetch(`${origin}/healthz`)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error('The gateway did not answer /healthz within 30 s');
    await new Promise((done) => setTimeout(done, 250));
  }

  const agentCall = (token, params) =>
    fetch(resource, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
    }).catch(() => undefined);
  // One failed tool call, so the trace explorer has a stored (error) request to draw.
  await agentCall(mint('mcp:invoke', 'smoke-agent'), { name: 'no_such_tool' });
  // One refused call by an app of the person, so the Overview has a run to tell of.
  await agentCall(mint('mcp:invoke', 'smoke-person', { client: 'smoke-app' }), {
    name: 'mcp_call_tool',
    arguments: { server: 'missing', tool: 'send_mail', arguments: {} },
  });

  // Reads the gateway's own state as the signed-in person, so each step checks what it left behind.
  const gatewayRead = async (path) => {
    const res = await fetch(`${origin}/api/v1${path}`, {
      headers: { authorization: `Bearer ${mint('mcp:manage observability:read')}` },
    });
    return res.ok ? res.json() : null;
  };

  browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const context = await browser.newContext();
  await context.addInitScript(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    // Refused and missing routes (the signed-out check, the refused sign-in, optional probes) are
    // expected answers the page shows; the browser logs each as a failed resource load.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
      pageErrors.push(message.text());
    }
  });

  const response = await page.goto(`${origin}/console`);
  check(
    response?.headers()['content-security-policy']?.includes("script-src 'self'"),
    'the shell carries the strict CSP',
  );
  await page.getByRole('heading', { name: 'Sign in to your console' }).waitFor();
  check(
    (await page.getByLabel('Access token', { exact: true }).isVisible()) &&
      (await page.getByLabel('Access token', { exact: true }).inputValue()) === '',
    'the sign-in page renders with an empty token field',
  );

  await page.getByLabel('Access token', { exact: true }).fill(mint('mcp:manage mcp:invoke'));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('alert').waitFor();
  check((await page.getByRole('alert').textContent())?.includes('mcp:invoke'), 'a token with mcp:invoke is refused');
  check(
    (await page.getByLabel('Access token', { exact: true }).inputValue()) === '',
    'the token field is cleared after an answer',
  );

  await page.getByLabel('Access token', { exact: true }).fill(mint('mcp:manage observability:read'));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: /Home/, level: 1 }).waitFor();
  const cookies = await context.cookies();
  check(
    cookies.some((cookie) => cookie.name.endsWith('akmcp_console')) && new URL(page.url()).pathname === '/console',
    'a person with mcp:manage and observability:read signs in and gets a session',
  );
  const sessionCookie = cookies.find((cookie) => cookie.name.endsWith('akmcp_console'));
  check(
    sessionCookie?.httpOnly === true && sessionCookie.sameSite === 'Strict',
    'the session cookie is HttpOnly and Strict',
  );
  check(
    await page.evaluate(() => Object.keys(window.localStorage).every((key) => key === 'akmcp-console-theme')),
    'nothing but the theme is in localStorage',
  );

  const nav = page.getByRole('navigation', { name: 'Console' });
  // The theme lives in the account menu at the foot of the sidebar, which a phone keeps behind "More".
  const chooseTheme = async (theme) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('.account summary').click();
    await page.getByRole('radio', { name: theme }).check({ force: true });
    await page.locator('.account').evaluate((menu) => {
      menu.open = false;
    });
  };
  // Each area is one sidebar link; its sections are tabs above the page.
  for (const [area, section, heading] of [
    ['Activity', 'All activity', 'Activity'],
    ['Activity', 'Traces', 'Traces'],
    ['Activity', 'Telemetry', 'Telemetry'],
    ['Activity', 'Health', 'Health'],
    ['Activity', 'Export and share', 'Export and share'],
    ['Servers', 'Your servers', 'Servers'],
    ['Servers', 'All tools', 'Servers'],
    ['Servers', 'Discover', 'Servers'],
    ['Skills', 'Skill Store', 'Skill Store'],
    ['Skills', 'Your skills', 'Skills'],
    ['API Vault', null, 'API Vault'],
    ['Needs you', null, 'Needs you'],
    ['Settings', 'Permission mode', 'Permission mode'],
    ['Home', null, /Home/],
  ]) {
    await nav.getByRole('link', { name: area }).click();
    const current = section
      ? page.getByRole('navigation', { name: `${area} sections` }).getByRole('link', { name: section })
      : nav.getByRole('link', { name: area });
    // The technical sections wait behind "Advanced".
    if (section && !(await current.isVisible())) {
      await page
        .getByRole('navigation', { name: `${area} sections` })
        .getByText('Advanced', { exact: true })
        .click();
    }
    if (section) await current.click();
    await page.getByRole('heading', { name: heading, level: 1, exact: typeof heading === 'string' }).waitFor();
    check(
      (await current.getAttribute('aria-current')) === 'page' &&
        (await nav.getByRole('link', { name: area }).getAttribute('aria-current')) === 'page',
      `${section ?? area} opens and is marked current`,
    );
  }

  check((await nav.getByRole('link', { name: 'Sessions' }).count()) === 0, 'Sessions is not listed while Swarm is off');
  await page.goto(`${origin}/console/swarm`);
  await page.getByRole('heading', { name: 'Not found', level: 1 }).waitFor();
  check(true, 'the Swarm page does not exist while its module is off');
  await page.goto(`${origin}/console`);

  // First-run onboarding reads what the gateway reports: with no connection, adding one is next.
  await page.getByRole('heading', { name: 'Get started' }).waitFor();
  check(
    (await page.locator('section[aria-labelledby="get-started-title"]').textContent())?.includes('Add a server'),
    'onboarding points at adding a server',
  );

  // Management changes go through the proxy with the CSRF header; each answer is shown, never resent.
  await page.goto(`${origin}/console/connections/new`);
  await page.getByRole('heading', { name: 'Add a server', level: 1 }).waitFor();
  await page.locator('#import-config > summary').click();
  await page
    .getByLabel('Configuration JSON')
    .fill(JSON.stringify({ mcpServers: { local: { command: 'npx', args: ['server'] } } }));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page
    .getByText('stdio_unsupported')
    .or(page.getByText('never runs commands', { exact: false }))
    .first()
    .waitFor();
  check(
    (await gatewayRead('/connections'))?.total === 0,
    'an import preview refuses a local command and stores no connection',
  );

  // The database runner is a connector of the database form; the older link lands there.
  await page.goto(`${origin}/console/connections/new?kind=database-runner`);
  await page.getByRole('heading', { name: 'Connect a database', level: 1 }).waitFor();
  await page.getByLabel('Runner HTTPS URL').fill('https://runner.test/mcp');
  const runnerGrant = randomUUID();
  await page.getByLabel('Runner grant', { exact: true }).fill(runnerGrant);
  check(!(await page.locator('main').textContent())?.includes(runnerGrant), 'the runner form never shows the grant');
  for (const theme of ['Light', 'Dark']) {
    await chooseTheme(theme);
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      check(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `database form fits ${width} px (${theme})`,
      );
    }
  }
  await chooseTheme('System');

  // A chat link picks the connector and name; nothing is connected until the form is submitted.
  await page.goto(`${origin}/console/databases/new?engine=mysql&name=reporting`);
  await page.getByText('A link filled in this form', { exact: false }).waitFor();
  check(
    (await page.getByLabel('Connection name', { exact: true }).inputValue()) === 'reporting',
    'a database link fills the name',
  );

  // A link fills the form and names the host; nothing is added until Add is pressed.
  await page.goto(`${origin}/console/connections/new?url=mcp.example.test%2Fmcp&name=notes`);
  await page.getByText('A link filled in this address', { exact: false }).waitFor();
  check(
    (await page.getByLabel('Server address', { exact: true }).inputValue()) === 'mcp.example.test/mcp' &&
      (await page.getByLabel('Name', { exact: true }).inputValue()) === 'notes' &&
      (await page.locator('.connects-to').textContent())?.includes('mcp.example.test') &&
      (await gatewayRead('/connections'))?.total === 0,
    'a link fills the form without adding anything',
  );

  await page.goto(`${origin}/console/connections/new`);
  await page.getByLabel('Server address', { exact: true }).fill('127.0.0.1/mcp');
  check((await page.getByLabel('Name', { exact: true }).inputValue()) === 'server', 'the name follows the address');
  await page.getByLabel('Name', { exact: true }).fill('smoke');
  await page.getByText('It needs a key or token', { exact: true }).click();
  await page.getByLabel('Key or token', { exact: true }).fill('smoke-secret-value');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByText('That address is not allowed', { exact: false }).first().waitFor();
  check(
    (await page.getByLabel('Key or token', { exact: true }).inputValue()) === '',
    'the credential field is cleared once sent',
  );

  await page.goto(`${origin}/console/connections`);
  await page.locator('details.server-exposure > summary').click();
  await page.getByRole('heading', { name: 'Exposure profile' }).waitFor();
  await page.getByRole('combobox', { name: /^Mode/ }).selectOption('direct');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('saved', { exact: true }).waitFor();
  const profiles = await gatewayRead('/profiles');
  check(
    profiles?.effective?.mode === 'direct' &&
      profiles.items.some((profile) => !profile.builtIn && profile.isDefault && profile.mode === 'direct'),
    'the exposure mode is saved as a stored default profile',
  );

  await page.goto(`${origin}/console/observability/health`);
  await page.locator('details.health-advanced > summary').click();
  await page.getByRole('button', { name: 'Edit Approval waiting' }).click();
  await page.getByLabel(/^Threshold/).fill('15');
  await page.getByRole('button', { name: 'Save rule' }).click();
  await page.getByText('“Approval waiting” updated', { exact: false }).waitFor();
  const rules = await gatewayRead('/observability/attention/rules');
  check(
    rules?.items.find((item) => item.rule === 'approval_waiting')?.threshold === 15,
    'an Attention Inbox rule setting is saved',
  );

  await page.goto(`${origin}/console/approvals`);
  await page.getByText('No call is waiting for approval.').waitFor();
  check(
    (await gatewayRead('/approvals?status=pending'))?.items.length === 0,
    'the approvals page shows the pending queue the gateway holds (empty)',
  );

  await page.getByRole('button', { name: 'Review risky actions instead' }).click();
  await page.getByText('It applies from the next call.', { exact: false }).waitFor();
  const permissions = await gatewayRead('/permissions');
  check(
    permissions?.mode === 'default' && permissions.source === 'chosen',
    'the approvals page turns review on, stored as chosen',
  );

  // Stopping every agent: asked once, held on every page, undone on the banner; keyboard only.
  const stopButton = nav.locator('[data-stop-agents]');
  const question = page.getByRole('group', { name: 'Stop all agents?' });
  // The focus is set right after the question is drawn; a key pressed before that lands on the safe answer.
  const asked = () =>
    page.waitForFunction(() => document.activeElement?.textContent === 'Keep working', null, { timeout: 2000 });
  await stopButton.press('Enter');
  await question.waitFor();
  await asked();
  check(true, 'the question about stopping starts on the harmless answer');
  const fitsAt = async (name, reopen) => {
    for (const theme of ['Light', 'Dark']) {
      await chooseTheme(theme);
      await reopen?.();
      for (const width of [390, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        check(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `${name} fits ${width} px (${theme})`,
        );
        if (process.env.CONSOLE_SMOKE_SHOTS) {
          await page.screenshot({ path: `${process.env.CONSOLE_SMOKE_SHOTS}/${name}-${theme}-${width}.png` });
        }
      }
    }
    await chooseTheme('System');
  };
  await fitsAt('stop-question', async () => {
    await question.waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await stopButton.press('Enter');
    await asked();
  });
  await stopButton.press('Enter');
  await asked();
  await question.getByRole('button', { name: 'Keep working' }).focus();
  await page.keyboard.press('Escape');
  await question.waitFor({ state: 'detached' });
  // The focus goes back a tick after the question is gone.
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-stop-agents'), null, { timeout: 2000 });
  check(
    (await page.evaluate(() => document.activeElement?.hasAttribute('data-stop-agents') === true)) &&
      (await gatewayRead('/permissions'))?.stoppedAt === null,
    'Escape stops nothing and returns the focus to the button',
  );
  await stopButton.press('Enter');
  await asked();
  await question.getByRole('button', { name: 'Stop all agents' }).press('Enter');
  await page.getByText('All your agents are stopped.').waitFor();
  check(typeof (await gatewayRead('/permissions'))?.stoppedAt === 'number', 'one confirmation stops every agent');
  check((await stopButton.count()) === 0, 'the stop button is gone while agents are stopped');
  const focused = () => page.evaluate(() => document.activeElement?.textContent ?? '');
  check((await focused()).includes('All your agents are stopped.'), 'the focus follows to what the stop did');
  await fitsAt('stopped-banner');
  await page.goto(`${origin}/console/connections`);
  await page.getByText('All your agents are stopped.').waitFor();
  await page.getByRole('button', { name: 'Let agents work again' }).press('Enter');
  await page.getByText('Your agents can work again.', { exact: false }).waitFor();
  await stopButton.waitFor();
  check((await focused()).includes('Your agents can work again.'), 'the focus follows to what the resume did');
  check((await gatewayRead('/permissions'))?.stoppedAt === null, 'agents work again from the banner of any page');

  // What the agents did, from the calls made before this browser opened.
  await page.goto(`${origin}/console`);
  await page.locator('details.home-details > summary').click();
  const runs = page.getByRole('region', { name: 'What your agents did' });
  await runs.locator('.run-list details').first().waitFor();
  const firstRun = runs.locator('.run-list summary').first();
  await firstRun.focus();
  await page.keyboard.press('Enter');
  check((await runs.locator('.run-list details[open]').count()) === 1, 'a run opens with the keyboard');
  await fitsAt('run-summary');
  const week = page.waitForResponse((answer) => answer.url().includes('/observability/runs'));
  await runs.getByRole('combobox').selectOption('7');
  check((await week).ok(), 'the last 7 days can be read');

  // The answer to a stop is lost on the way back: the next read shows what holds, and nothing contradicts it.
  await page.route('**/permissions/stop', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await stopButton.press('Enter');
  await asked();
  await question.getByRole('button', { name: 'Stop all agents' }).press('Enter');
  await page.getByText('All your agents are stopped.').waitFor();
  check(
    (await page.getByText('the stop was not confirmed', { exact: false }).count()) === 0 &&
      (await page.getByText('Your agents can work again.', { exact: false }).count()) === 0,
    'a stop whose answer was lost shows only that agents are stopped',
  );
  await page.unroute('**/permissions/stop');
  await page.getByRole('button', { name: 'Let agents work again' }).press('Enter');
  await stopButton.waitFor();

  await page.goto(`${origin}/console/observability/traces`);
  await page.getByRole('heading', { name: 'Traces', level: 1 }).waitFor();
  const traceLink = page.locator('a[href^="/console/observability/traces/"]').first();
  await traceLink
    .or(page.getByText('No stored request'))
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => undefined);
  if (await traceLink.count()) {
    await traceLink.click();
    await page.getByRole('heading', { name: 'Waterfall' }).waitFor();
    const width = await page
      .locator('.waterfall .bar')
      .first()
      .evaluate((bar) => bar.getBoundingClientRect().width);
    check(width > 0, 'the trace waterfall draws its bars under the CSP');
  } else {
    console.log('skip the trace explorer stored no request to draw');
  }

  await chooseTheme('Dark');
  check((await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 'the dark theme applies');
  await chooseTheme('System');
  check((await page.evaluate(() => document.documentElement.dataset.theme)) === undefined, 'the system theme applies');

  await page.goto(`${origin}/console`);
  await page.getByRole('heading', { name: /Home/, level: 1 }).waitFor();
  await page.keyboard.press('Tab');
  check(
    (await page.evaluate(() => document.activeElement?.textContent)) === 'Skip to content',
    'the first Tab reaches the skip link',
  );
  await page.keyboard.press('Tab');
  check(
    await page.evaluate(() => document.activeElement?.closest('#sidenav') !== null),
    'the next Tab moves into the sidebar',
  );

  await page.setViewportSize({ width: 390, height: 800 });
  const menu = page.getByRole('button', { name: 'More' });
  check(await menu.isVisible(), 'the More button appears on a narrow screen');
  await menu.press('Enter');
  await nav.waitFor({ state: 'visible', timeout: 5000 });
  check((await menu.getAttribute('aria-expanded')) === 'true', 'the menu toggle reports its state');
  await nav.getByRole('link', { name: 'Skills' }).click();
  await page.getByText('The skill library is not turned on', { exact: false }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'Skills', level: 1, exact: true }).waitFor();
  check(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    'mobile library fits the viewport',
  );
  await page.goBack();
  await page.getByRole('heading', { name: /Home/, level: 1 }).waitFor();
  await page.setViewportSize({ width: 1280, height: 800 });

  for (const path of [
    '',
    '/approvals',
    '/connections',
    '/connections/new',
    '/tools',
    '/discover',
    '/skills/store',
    '/skills/library',
    '/api-vault',
    '/observability/audit',
    '/observability/traces',
    '/observability/telemetry',
    '/observability/health',
    '/observability/diagnostics',
    '/settings/permission',
  ]) {
    await page.goto(`${origin}/console${path}`);
    await page.locator('main h1').first().waitFor();
    await page.waitForLoadState('networkidle');
    const wide = [];
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) wide.push(width);
    }
    check(wide.length === 0, `${path || '/home'} fits 390 to 1440 px (too wide at: ${wide.join(', ') || 'none'})`);
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  // What lies over the page closes on a press outside it and on Escape, and the focus is not lost.
  const overlays = async (name, open, shown) => {
    for (const [how, close] of [
      ['a press outside', () => page.mouse.click(1275, 795)],
      ['Escape', () => page.keyboard.press('Escape')],
    ]) {
      await open();
      await shown.waitFor({ state: 'visible' });
      // A <details> reports that it opened a task later; a person is never that fast.
      await page.waitForTimeout(100);
      await close();
      await shown.waitFor({ state: 'hidden', timeout: 3000 });
      check(true, `${name} closes on ${how}`);
      await page.waitForTimeout(50);
      check(
        await page.evaluate(() => document.activeElement !== document.body),
        `${name} keeps the focus after ${how}`,
      );
    }
  };
  // Adding an API takes its document and a key; the name is read from the document.
  await page.goto(`${origin}/console/api-vault`);
  const addApi = page.getByRole('button', { name: 'Add an API' });
  const dialog = page.locator('dialog[open]');
  const fits = async (what) => {
    for (const theme of ['Dark', 'Light']) {
      await page.emulateMedia({ colorScheme: theme.toLowerCase() });
      for (const width of [390, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        check(
          await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
          `${what} fits ${width} px (${theme})`,
        );
        if (process.env.CONSOLE_SMOKE_SHOTS && (width === 390 || width === 1440)) {
          const file = `api-${what.split(' ').at(-1)}-${theme}-${width}.png`;
          await page.screenshot({ path: `${process.env.CONSOLE_SMOKE_SHOTS}/${file}` });
        }
      }
    }
    await page.emulateMedia({ colorScheme: null });
  };
  await addApi.press('Enter');
  await dialog.getByRole('button', { name: 'Base URL' }).press('Enter');
  await dialog.locator('summary').press('Enter');
  await fits('the base URL form');
  await dialog.getByRole('button', { name: 'Paste text' }).press('Enter');
  const spec = {
    openapi: '3.0.3',
    info: { title: 'Order Desk', version: '1' },
    // A public address, so the check needs no name lookup; nothing is ever sent to it.
    servers: [{ url: 'https://93.184.216.34/v1' }],
    components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
    security: [{ token: [] }],
    paths: { '/orders': { get: { operationId: 'list_orders', responses: { 200: { description: 'ok' } } } } },
  };
  await dialog.getByLabel('Import document').fill(JSON.stringify(spec));
  const apiKey = randomUUID();
  await dialog.getByLabel('API key (optional)').fill(apiKey);
  check((await dialog.getByLabel('Name', { exact: true }).count()) === 0, 'no name is asked before the document');
  await dialog.getByRole('button', { name: 'Review import' }).press('Enter');
  await dialog.getByLabel('Name', { exact: true }).waitFor();
  check((await dialog.getByLabel('Name', { exact: true }).inputValue()) === 'order-desk', 'the document names the API');
  await fits('the import review');
  await dialog.getByRole('button', { name: 'Test and preview' }).press('Enter');
  await dialog.getByRole('button', { name: 'Confirm and save' }).press('Enter');
  await page.waitForURL(/\/console\/api-vault\/[^/]+$/);
  const added = (await gatewayRead('/connections?kind=rest'))?.items?.find((item) => item.name === 'order-desk');
  const sealed = added ? (await gatewayRead(`/connections/${added.id}/environments`))?.items : [];
  check(sealed?.some((environment) => environment.hasCredential) === true, 'the typed key is sealed after the import');
  const tools = added ? (await gatewayRead(`/connections/${added.id}/tools`))?.items : [];
  check(
    tools?.some((tool) => tool.name === 'list_orders' && tool.state === 'active') === true,
    'the read endpoint stays on after the key is sealed',
  );
  check(!(await page.locator('body').innerText()).includes(apiKey), 'the key is never shown');

  await page.goto(`${origin}/console/api-vault`);
  await overlays('the add API dialog', () => addApi.press('Enter'), dialog);
  await overlays('search', () => page.keyboard.press('Control+k'), page.locator('dialog[open]'));
  await overlays(
    'the account menu',
    () => page.locator('.account summary').press('Enter'),
    page.getByRole('radio', { name: 'System' }),
  );

  // The setup page an agent's one link opens. No real server can be reached from here, so the gateway's
  // answers are stood in for: one server of each kind of need, and the one change is recorded.
  const need = (code, message, blocks = true) => ({ code, message, blocks });
  const server = (name, needs, more = {}) => ({
    name,
    connectionId: `id-${name}`,
    kind: 'mcp',
    authType: 'oauth',
    url: `https://${name}.example/mcp`,
    environment: null,
    runtime: null,
    needs,
    toolsWaiting: 0,
    ...more,
  });
  let turnedOn = null;
  let offline = false;
  let keyAddress = 'https://billing.example/v1';
  let signIns = 0;
  await page.route('**/console/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/setup')) {
      if (offline) return route.fulfill({ status: 503, json: { error: 'unavailable', message: 'Setup is away' } });
      const servers = [
        server('notes', turnedOn ? [] : [need('server_disabled', 'The server is turned off')]),
        server('billing', [need('credential_missing', 'The server has no key')], {
          kind: 'rest',
          authType: 'header',
          environment: { id: 'env-1', name: 'production', ownKey: true },
          runtime: 'cloud',
          url: keyAddress,
        }),
        server('issues', [need('sign_in_ends', 'The sign-in ends in 3 hours', false)]),
        server('a-server-with-a-quite-long-name-that-wraps', [], { toolsWaiting: 2 }),
        server('missing', [need('server_missing', 'No server has this name')], { connectionId: null, url: null }),
      ];
      return route.fulfill({ json: { ready: false, servers } });
    }
    if (path.endsWith('/oauth/start')) {
      signIns += 1;
      return route.fulfill({
        json: {
          authorizationUrl: 'https://issues.example/authorize',
          issuer: 'https://issues.example',
          expiresAt: Date.now() + 600_000,
        },
      });
    }
    if (path.endsWith('/connections/id-notes') && request.method() === 'PATCH') {
      turnedOn = request.postDataJSON();
      return route.fulfill({ json: { connection: {} } });
    }
    return route.fallback();
  });
  await page.goto(`${origin}/console/setup/notes/billing/issues/missing`);
  await page.getByText('3 of 5 servers need you.').waitFor();
  for (const theme of ['light', 'dark']) {
    await chooseTheme(theme === 'light' ? 'Light' : 'Dark');
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      check(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `the setup page fits ${width} px (${theme})`,
      );
      if (process.env.CONSOLE_SMOKE_SHOTS) {
        await page.screenshot({
          path: `${process.env.CONSOLE_SMOKE_SHOTS}/setup-${theme}-${width}.png`,
          fullPage: true,
        });
      }
    }
  }
  await chooseTheme('System');
  await page.getByRole('button', { name: 'Turn on notes' }).press('Enter');
  await page.getByText('2 of 5 servers need you.').waitFor();
  check(turnedOn?.enabled === true, 'the setup page turns a server on with the keyboard and checks again');
  check(
    (await page.evaluate(() => document.activeElement?.textContent))?.includes('servers need you') === true,
    'the focus moves from a completed step to what is left',
  );
  const key = page.getByRole('form', { name: 'Key for billing' }).getByLabel('Value');
  await key.fill('typed');
  await page.getByRole('button', { name: 'Sign in to issues' }).press('Enter');
  await page.getByRole('link', { name: 'Open the sign-in page of issues' }).waitFor();
  offline = true;
  await page.getByRole('button', { name: 'Check again' }).click();
  await page.getByText('Setup is away').waitFor();
  check(
    (await key.inputValue()) === 'typed' &&
      (await page.getByRole('link', { name: 'Open the sign-in page of issues' }).isVisible()),
    'a check that fails keeps the typed key and the started sign-in',
  );
  offline = false;
  keyAddress = 'https://elsewhere.example/v1';
  await page.getByRole('button', { name: 'Check again' }).click();
  await page.getByText('The address changed while this page was open').waitFor();
  check((await key.inputValue()) === '', 'a typed key is not kept for another address');
  await page.getByRole('button', { name: 'Start the sign-in again' }).press('Enter');
  await page.waitForTimeout(300);
  check(
    signIns === 2 &&
      (await page.evaluate(() => document.activeElement?.textContent)) === 'Open the sign-in page of issues',
    'a sign-in can be started again, and the focus moves to its link',
  );
  await page.unroute('**/console/api/**');

  // The pages above spent this minute's observability queries (the limit is per owner, per clock
  // minute), so the database walk, which reads activity, starts in a fresh one.
  await page.waitForTimeout(60_000 - (Date.now() % 60_000) + 1000);
  await smokeDatabases({ page, chooseTheme, check, mint });
  await page.locator('.account summary').click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('heading', { name: 'Sign in to your console' }).waitFor();
  check(
    !(await context.cookies()).some((cookie) => cookie.name.endsWith('akmcp_console')),
    'signing out returns to the sign-in page and clears the session cookie',
  );

  const violations = await page.evaluate(() => window.__violations);
  check(violations.length === 0, `no CSP violation (${violations.join('; ') || 'none'})`);
  check(pageErrors.length === 0, `no page error (${pageErrors.join('; ') || 'none'})`);

  await smokeSwarm({ chromium, issuer, port: port + 1, check, mint });
} catch (error) {
  // A browser error may quote what was typed, so a pasted token is cut out of it.
  failures.push(String(error?.message ?? error).replace(/eyJ[\w.-]+/g, '[token]'));
} finally {
  await browser?.close().catch(() => undefined);
  gateway.kill('SIGTERM');
  databaseFixture.cleanup();
  issuerServer.close();
}

if (failures.length > 0) {
  console.error(gatewayLog.split('\n').slice(-20).join('\n'));
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log('The console smoke test passed');
