// The Swarm part of console-smoke.mjs: drives the Swarm pages in a real browser, at phone to desktop
// widths, by keyboard and in dark mode, against the real gateway app over scripted agents.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { smokeSwarmGraph } from './console-smoke-swarm-graph.mjs';
import { smokeSwarmTriggers } from './console-smoke-swarm-triggers.mjs';

const WIDTHS = [390, 768, 1024, 1440];
const CLIENT = 'smoke-console';
const root = resolve(import.meta.dirname, '..');

const CODING = {
  idempotencyKey: 'fix-login',
  goal: 'Fix sessions that stay signed in one second too long',
  instructions: 'Find the off-by-one in the session check, fix it and add a test.',
  profile: 'coding',
  capMicros: 1_000_000,
  maxTokens: 500_000,
  maxToolCalls: 200,
  repository: { repository: 'acme/shop', issue: 42 },
};
const PRIVATE = {
  idempotencyKey: 'sales',
  goal: 'Summarize the sales of last month',
  privacy: 'private',
};
const LINKED = {
  idempotencyKey: 'issues',
  goal: 'Work through the open issues of the shop',
  profile: 'coding',
  repository: { repository: 'acme/shop' },
};
const HANDED_OVER = {
  idempotencyKey: 'three-issues',
  goal: 'Clear the open cart issues',
  capMicros: 2_000_000,
  profile: 'coding',
  repository: { repository: 'acme/shop', issues: [{ issue: 30 }, { issue: 31 }, { issue: 32, after: [31] }] },
};
/** Issue 40 works until the end; the others wait for it, and 43 needs 41. */
const IN_ORDER = {
  idempotencyKey: 'in-order',
  goal: 'Improve the checkout step by step',
  capMicros: 2_000_000,
  profile: 'coding',
  repository: {
    repository: 'acme/shop',
    issues: [{ issue: 40 }, { issue: 41, after: [40] }, { issue: 42, after: [40] }, { issue: 43, after: [40, 41] }],
  },
};
const RESEARCH = {
  idempotencyKey: 'compare',
  goal: 'Compare three billing providers for a small shop',
  capMicros: 1_000_000,
};

async function smokeCloudflare({ page, check, shoot, focused }) {
  await page.getByRole('heading', { name: 'Cloudflare', level: 1 }).waitFor();
  const account = page.getByLabel('Cloudflare Account ID');
  const token = page.getByLabel('Cloudflare API Token');
  const key = page.getByLabel('Runtime signing key');
  const picker = page.getByRole('combobox', { name: 'Swarm runtime' });
  const submit = page.getByRole('button', { name: /Verify and (connect|replace)/ });
  await account.waitFor();
  await page.getByText('Run sessions on my infrastructure').click();
  check(
    (await token.getAttribute('type')) === 'password' &&
      (await key.getAttribute('type')) === 'password' &&
      !(await page.getByText('Cloudflare Workers AI').count()),
    'Cloudflare pairs Swarm resources with masked credentials',
  );
  await shoot('swarm-cloudflare');
  const runtimes = [];
  const observe = (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/console/api/v1/swarm/cloudflare')
      runtimes.push(request.postDataJSON().runtime);
  };
  page.on('request', observe);
  const save = async (id, signingKey = '') => {
    await account.fill(id.repeat(32));
    await token.fill('smoke-fixture');
    await key.fill(signingKey);
    await submit.click();
  };
  const cleared = async () => !(await token.inputValue()) && !(await key.inputValue()) && !(await picker.count());
  const signingKey = randomBytes(32).toString('hex');
  await save('c', signingKey);
  await page.getByText(/HTTP 502, provider_unavailable/).waitFor({ state: 'attached' });
  check(
    (await cleared()) && !(await page.getByText('Outcome unknown.').count()),
    'a refused verification clears secrets without warning that a change may have happened',
  );
  await save('a', signingKey);
  await picker.waitFor();
  check(
    (await focused('Choose a Worker')) &&
      (await picker.evaluate((select) => select.required && select.validity.valueMissing)) &&
      !(await page.getByText('That did not work').count()) &&
      (await token.inputValue()) === 'smoke-fixture' &&
      (await key.inputValue()) === signingKey,
    'the runtime prompt takes focus with no default, retaining the masked inputs',
  );
  await shoot('swarm-cloudflare-picker');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  check(await cleared(), 'cancel forgets both credentials and the offered Workers');
  await save('a', signingKey);
  await picker.selectOption('smoke-one');
  await account.fill('b'.repeat(32));
  check(await cleared(), 'a different account cannot inherit the previous credentials or runtime');
  await token.fill('smoke-fixture');
  await submit.click();
  await page.locator('.swarm-resources code').getByText('smoke-only', { exact: true }).first().waitFor();
  check(await cleared(), 'one Worker connects on the first submission');
  await save('a');
  await picker.waitFor();
  await picker.pressSequentially('smoke-two');
  check(
    (await picker.inputValue()) === 'smoke-two' &&
      runtimes.length === 5 &&
      runtimes.every((value) => value === undefined),
    'choosing a Worker never resubmits the form automatically',
  );
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.locator('.swarm-resources code').getByText('smoke-two', { exact: true }).first().waitFor();
  check(runtimes.length === 6 && runtimes[5] === 'smoke-two' && (await cleared()), 'the chosen Worker is saved once');
  page.off('request', observe);
}

/**
 * @param {{ chromium: any, issuer: string, port: number, check: (ok: unknown, message: string) => void,
 *   mint: (scope: string, subject: string, options: { client: string, audience: string }) => string }} smoke
 */
export async function smokeSwarm({ chromium, issuer, port, check, mint }) {
  const origin = `http://127.0.0.1:${port}`;
  const audience = `${origin}/mcp`;
  const webhookSecret = randomBytes(32).toString('hex');
  const shots = process.env.CONSOLE_SMOKE_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'console-smoke-'));
  const outfile = join(work, 'gateway.mjs');
  await build({
    entryPoints: [resolve(root, 'scripts/console-smoke-swarm-gateway.mjs')],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    loader: { '.wasm': 'binary' },
    // The workspace packages, resolved the way the packages themselves see them.
    nodePaths: ['apps/node', 'packages/core'].map((path) => resolve(root, path, 'node_modules')),
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: 'error',
  });
  const gateway = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', outfile], {
    stdio: ['pipe', 'inherit', 'inherit'],
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      MCP_RESOURCE_URL: audience,
      OAUTH_ISSUER: issuer,
      OAUTH_JWKS_URL: `${issuer}/jwks`,
      AUTH_MODE: 'required',
      DEPLOY_ENV: 'smoke',
      MODULES: 'gateway,swarm',
      ARTIFACTS_ENABLED: 'true',
      DATA_ENCRYPTION_KEYS: JSON.stringify({ smoke: randomBytes(32).toString('base64') }),
      OBSERVABILITY_ENABLED: 'true',
      CONSOLE_ENABLED: 'true',
      CONSOLE_OAUTH_CLIENT_ID: CLIENT,
      SWARM_ENABLED: 'true',
      SWARM_LIMITS_CLIENT_ID: 'smoke-account-page',
      SWARM_GITHUB_ENABLED: 'true',
      SWARM_GITHUB_TRIGGERS_ENABLED: 'true',
      SWARM_GITHUB_WEBHOOK_SECRET: webhookSecret,
      SWARM_PREVIEW_DOMAIN: 'preview-smoke.test',
      SWARM_ISSUES_PER_RUN: '10',
      SWARM_RUNTIME_KEY: randomBytes(32).toString('hex'),
    },
  });
  const agent = mint('swarm:read swarm:run', 'smoke-person', { client: 'smoke-agent', audience });
  const api = async (path, body) => {
    const response = await fetch(`${origin}/api/v1/swarm${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${agent}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return response.json();
  };
  /** A file the agent uploads to hand it to a run. */
  const attach = async (filename, mimeType, content) => {
    const upload = async (path, body) =>
      (
        await fetch(`${origin}/api/v1/artifacts${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mint('mcp:manage', 'smoke-person', { client: 'smoke-agent', audience })}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body ?? {}),
        })
      ).json();
    const reserved = await upload('', { filename, mimeType, size: content.length });
    await fetch(reserved.upload.url, { method: 'PUT', headers: reserved.upload.headers, body: content });
    await upload(`/${reserved.artifact.id}/finalize`);
    return reserved.artifact.id;
  };

  let browser;
  try {
    const deadline = Date.now() + 30_000;
    while (
      !(await fetch(`${origin}/healthz`).then(
        ({ ok }) => ok,
        () => false,
      ))
    ) {
      if (gateway.exitCode !== null || Date.now() > deadline) throw new Error('The Swarm gateway did not start');
      await new Promise((done) => setTimeout(done, 200));
    }
    browser = await chromium.launch({ args: ['--no-proxy-server'] });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Ho_Chi_Minh' });
    await context.addInitScript(() => {
      window.__violations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__violations.push(`${event.violatedDirective} ${event.blockedURI}`);
      });
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    /** One screenshot per width, each checked for anything wider than the screen. */
    const shoot = async (name, schemes = ['light', 'dark']) => {
      const wide = [];
      for (const scheme of schemes) {
        await page.emulateMedia({ colorScheme: scheme });
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 844 });
          if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) wide.push(width);
          if (shots) await page.screenshot({ path: join(shots, `${name}-${scheme}-${width}.png`), fullPage: true });
        }
      }
      await page.setViewportSize({ width: 390, height: 844 });
      check(wide.length === 0, `${name} fits every width in light and dark (${wide.join(', ') || 'none too wide'})`);
    };
    /** Move with Tab alone until the named control has focus; fails when the keyboard cannot reach it. */
    const tabTo = async (name) => {
      await page.evaluate(() => {
        document.activeElement?.blur();
        window.getSelection()?.removeAllRanges();
      });
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press('Tab');
        const focused = await page.evaluate(() => document.activeElement?.textContent?.trim());
        if (focused?.startsWith(name)) {
          const ring = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
          check(ring !== 'none', `${name} is reached by keyboard and shows its focus`);
          return;
        }
      }
      throw new Error(`The keyboard does not reach ${name}`);
    };
    /** The same for a button that only its accessible name tells apart. */
    const pressedName = async (name) => {
      await page.evaluate(() => document.activeElement?.blur());
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press('Tab');
        const label = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
        if (label?.startsWith(name)) return page.keyboard.press('Enter');
      }
      throw new Error(`The keyboard does not reach ${name}`);
    };
    const pressed = async (name) => {
      await tabTo(name);
      await page.keyboard.press('Enter');
    };
    const focused = (name) =>
      page
        .waitForFunction((start) => document.activeElement?.textContent?.trim().startsWith(start), name, {
          timeout: 3_000,
        })
        .then(
          () => true,
          () => false,
        );
    const signIn = async (subject = 'smoke-person') => {
      await page.goto(`${origin}/console`);
      const paste = page.getByLabel('Access token', { exact: true });
      // With browser sign-in configured, pasting a token is the folded-away second way in.
      await page.locator('details.sign-in-fallback > summary').click();
      const token = mint('mcp:manage observability:read swarm:read swarm:manage', subject, {
        client: CLIENT,
        audience,
      });
      await paste.fill(token);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByRole('heading', { name: 'Home', level: 1 }).waitFor();
    };

    /** Show one part of the session page. */
    const part = (name) => page.getByRole('tab', { name }).click();
    /** What the part that is shown holds. */
    const pane = () => page.getByRole('tabpanel');
    const review = () =>
      page
        .getByRole('button', { name: /^Review:/ })
        .first()
        .click();
    const openSettings = (path) => page.goto(`${origin}/console/swarm${path}`);
    /** The console's one stop control, in the sidebar or the mobile header. */
    const stopAllButton = () => page.getByRole('button', { name: 'Stop all', exact: true });

    await signIn();
    await page.getByRole('navigation', { name: 'Quick links' }).getByRole('link', { name: 'Sessions' }).click();
    await page.getByText('No runs yet').waitFor();
    check(
      await page.getByText('Runs start from chat', { exact: false }).isVisible(),
      'an empty Swarm says how to start',
    );
    await shoot('swarm-empty');

    // The agent needs GitHub first and hands the person a link; one sign-in at GitHub connects it.
    const unconnected = await api('/runs', CODING);
    check(unconnected.error === 'github_not_connected', 'an agent is told that GitHub is not connected');
    let answer = 'error=access_denied';
    const returned = [];
    await page.route('https://github.com/**', (route) => {
      const { searchParams } = new URL(route.request().url());
      const location = `${origin}/console/swarm/github?${answer}&state=${searchParams.get('state')}`;
      returned.push(location);
      return route.fulfill({ status: 302, headers: { location } });
    });
    await page.goto(unconnected.message.match(/http\S+/)?.[0] ?? '');
    check(
      await page
        .waitForFunction(() => document.activeElement?.classList.contains('swarm-github'), null, { timeout: 3_000 })
        .then(
          () => true,
          () => false,
        ),
      'the link of the agent opens at the place that connects GitHub',
    );
    const install = page.getByRole('link', { name: 'Install GitHub App', exact: true });
    await install.waitFor();
    check(
      (await install.getAttribute('href')) === 'https://github.com/apps/swarm-fixture/installations/new',
      'the owner gets the verified App installation link',
    );
    await shoot('swarm-github');
    await pressed('Connect GitHub');
    await page.getByText('GitHub was not connected.', { exact: false }).waitFor();
    // The callback message is available before the asynchronous installation lookup finishes.
    await page.getByRole('button', { name: 'Connect GitHub', exact: true }).waitFor();
    // GitHub adds the installation to the address when the App is installed on the way.
    answer = 'code=smoke-code&installation_id=99&setup_action=install';
    await pressed('Connect GitHub');
    await page.getByText('Connected as smoke-person', { exact: false }).waitFor();
    check(
      returned.length === 2 && page.url() === `${origin}/console/swarm/github`,
      'after connecting, the address holds nothing GitHub sent',
    );
    await page.getByRole('heading', { name: 'Repositories (13)' }).waitFor();
    const listedRows = page.locator('.swarm-repositories li');
    await page.getByRole('searchbox', { name: 'Search repositories' }).fill('project-13');
    check((await listedRows.count()) === 1, 'the connected account sees its repositories and can find one by name');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page.getByRole('combobox', { name: 'Owner' }).selectOption('smoke-organization');
    check((await listedRows.count()) === 1, 'the repositories of one owner can be shown alone');
    await page.getByRole('combobox', { name: 'Visibility' }).selectOption('private');
    check(
      (await listedRows.count()) === 0 && (await page.getByText('No repository matches.').isVisible()),
      'filters that match nothing say so',
    );
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await shoot('swarm-github-connected');
    await page.reload();
    await page.getByText('Connected as smoke-person', { exact: false }).waitFor();
    await pressed('Disconnect GitHub');
    check(await focused('Keep it connected'), 'disconnecting asks once, with the focus on the way out');
    await page.getByRole('button', { name: 'Disconnect GitHub', exact: true }).click();
    await page.getByRole('button', { name: 'Connect GitHub' }).click();
    await page.getByText('Connected as smoke-person', { exact: false }).waitFor();
    // The answer to the console got lost, before the gateway heard of the other account or after it
    // switched. The page cannot tell, so it names the account that is connected now.
    const complete = '**/console/api/v1/swarm/github/complete';
    answer = 'code=smoke-other';
    for (const [arrives, login] of [
      [false, 'smoke-person'],
      [true, 'smoke-other'],
    ]) {
      await page.route(complete, async (route) => {
        if (arrives) await route.fetch();
        await route.abort();
      });
      await page.getByRole('button', { name: 'Use another account' }).click();
      await page.getByText(`GitHub is connected as ${login}. If that is not`, { exact: false }).waitFor();
      await page.unroute(complete);
    }
    await shoot('swarm-github-unsure');
    answer = 'code=smoke-code';
    await page.getByRole('button', { name: 'Use another account' }).click();
    await page.getByText('Connected as smoke-person', { exact: false }).waitFor();
    check(
      await page.getByText('GitHub is connected. Tell your agent to go ahead.').isVisible(),
      'after a lost answer the page names the connected account, and trying again works',
    );
    await page.unroute('https://github.com/**');
    // The console session ended while the person was at GitHub: signing in again comes back without the
    // code, and the page says once that connecting was not finished.
    const cookies = await context.cookies();
    await context.clearCookies();
    await page.goto(`${origin}/console/swarm/github?code=smoke-code&state=smoke-state`);
    const entry = await page.getByRole('link', { name: 'Sign in with AgentKit' }).getAttribute('href');
    const back = new URL(entry, origin).searchParams.get('return_to');
    check(
      back === '/console/swarm/github/interrupted' && !entry.includes('smoke'),
      'signing in again carries no GitHub code',
    );
    await context.addCookies(cookies);
    await page.goto(origin + back);
    const unfinished = page.getByText('Connecting GitHub was not finished', { exact: false });
    await unfinished.waitFor();
    // The page shows its text before the address changes.
    await page.waitForURL(`${origin}/console/swarm/github`, { timeout: 3_000 }).catch(() => undefined);
    check(page.url() === `${origin}/console/swarm/github`, 'an interrupted connection returns to the GitHub page');
    await shoot('swarm-github-interrupted');
    await page.reload();
    await page.getByText('Connected as smoke-person', { exact: false }).waitFor();
    check((await unfinished.count()) === 0, 'an interrupted connection is mentioned once');
    await page.goto(`${origin}/console/swarm`);
    await page.getByText('No runs yet').waitFor();

    // Give connection changes their own owner and mutation budget, independent of the run scenarios.
    await context.clearCookies();
    await signIn('smoke-cloudflare');
    await openSettings('/cloudflare');
    await smokeCloudflare({ page, check, shoot, focused });
    await context.clearCookies();
    await signIn();
    await page.goto(`${origin}/console/swarm`);

    // Exercise the real console proxy and gateway. The providers' HTTPS responses are scripted.
    await openSettings('?view=providers');
    const providers = page.getByRole('region', { name: 'Model providers' });
    const key = providers.getByLabel('DeepSeek API key', { exact: true });
    await key.waitFor();
    await tabTo('Verify and use DeepSeek');
    await page.keyboard.press('Shift+Tab');
    check(await key.evaluate((field) => document.activeElement === field), 'the keyboard reaches the key field');
    await key.fill('smoke-fixture');
    check((await key.getAttribute('type')) === 'password', 'the provider field masks the key');
    check(
      (await providers.getByLabel('OpenCode Go API key').getAttribute('type')) === 'password',
      'every owner may enter a masked personal OpenCode Go key',
    );
    check(
      await providers.getByRole('button', { name: 'Sign in with ChatGPT' }).isEnabled(),
      'ChatGPT sign-in is available',
    );
    await key.press('Enter');
    const replace = providers.getByLabel('Replace DeepSeek API key');
    await providers.getByLabel('Replace or remove DeepSeek key').click();
    await replace.waitFor();
    check((await replace.inputValue()) === '', 'the console forgets the submitted key');
    await providers.getByRole('button', { name: 'Test saved DeepSeek key' }).click();
    await providers.getByText('DeepSeek key verified.', { exact: false }).waitFor();
    await shoot('swarm-providers');
    await providers.getByRole('button', { name: 'Remove DeepSeek key…' }).click();
    await providers.getByRole('button', { name: 'Remove DeepSeek key', exact: true }).click();
    await key.waitFor();
    const go = providers.getByLabel('OpenCode Go API key', { exact: true });
    await go.fill('smoke-go-fixture');
    await go.press('Enter');
    await providers.getByLabel('Replace or remove OpenCode Go key').click();
    await providers.getByLabel('Replace OpenCode Go API key').waitFor();
    await providers.getByRole('button', { name: 'Remove OpenCode Go key…' }).click();
    await providers.getByRole('button', { name: 'Remove OpenCode Go key', exact: true }).click();
    await go.waitFor();
    await providers.getByRole('button', { name: 'Sign in with ChatGPT' }).click();
    await providers.getByText('TEST-1234', { exact: true }).waitFor();
    check(
      (await providers.getByRole('link', { name: 'OpenAI’s device login page' }).getAttribute('href')) ===
        'https://auth.openai.com/codex/device',
      'the code is entered only on the OpenAI device page',
    );
    await providers.getByRole('button', { name: 'Disconnect ChatGPT…' }).waitFor({ timeout: 15_000 });
    check(
      (await providers.getByText('TEST-1234', { exact: true }).count()) === 0,
      'the one-time code disappears after sign-in',
    );
    await providers.getByRole('button', { name: 'Disconnect ChatGPT…' }).click();
    await providers.getByRole('button', { name: 'Disconnect ChatGPT', exact: true }).click();
    await providers.getByRole('button', { name: 'Sign in with ChatGPT' }).waitFor();
    check(
      (await providers.locator('[data-selected="true"]').textContent())?.includes('Gateway default'),
      'removing the selected key restores the gateway default',
    );

    // Without limits a run would start at once. A limit set here applies to the next one, by keyboard alone.
    await page.getByRole('link', { name: 'Spending', exact: true }).click();
    const spending = page.getByRole('region', { name: 'Spending' });
    check(
      (await spending.getByText('No limit', { exact: true }).count()) === 3 &&
        (await spending.locator('.swarm-meter').count()) === 0,
      'without limits the page says so and shows no meter',
    );
    const dayEnds = spending.locator('time').first();
    const onClock = await dayEnds.evaluate(
      (time) =>
        new Date(time.dateTime).getUTCHours() === 0 &&
        time.textContent.includes('7:00') &&
        time.textContent.includes(
          new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(time.dateTime)),
        ),
    );
    check(onClock, 'the change of the day is shown on the clock of the reader');
    const perRun = spending.getByLabel('Limit for each run, in dollars');
    check((await perRun.inputValue()) === '5.00', 'a limit is offered with an amount that works as it is');
    await perRun.fill('0.01');
    check(
      await spending.getByRole('button', { name: 'Set the limit', exact: true }).isDisabled(),
      'an amount the gateway refuses cannot be sent',
    );
    await perRun.fill('0.50');
    await pressed('Set to $0.50 a run');
    await spending.getByText('Saved. This applies to runs that start from now on.').waitFor();
    await spending.getByRole('button', { name: 'Lower to $0.25 a run' }).waitFor();
    check(await focused('Saved. This applies'), 'after saving a limit the focus is on what it did');
    await perRun.fill('0.60');
    check(
      await spending.getByRole('button', { name: 'Lower the limit', exact: true }).isDisabled(),
      'a higher limit cannot be set here',
    );
    const raised = await page.evaluate(async () => {
      const send = (method, path, body) =>
        fetch(`/console/api/v1/swarm${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).then(({ status }) => status);
      return [
        await send('PUT', '/limits', { perRunMicros: null, perDayMicros: null, version: 1 }),
        await send('POST', '/limits/lower', { perRunMicros: 9_000_000 }),
      ];
    });
    check(
      raised.every((status) => status >= 400) && (await api('/limits')).perRunMicros === 500_000,
      `no request from this page raises or removes a limit (${raised.join(', ')})`,
    );
    await page.reload();
    await spending.getByText('$0.50', { exact: true }).waitFor();
    await page.goto(`${origin}/console/swarm`);
    await page.getByText('No runs yet').waitFor();

    // An agent asks for more than the limit; the person sees exactly what a yes allows and gives it by keyboard.
    const coding = { ...CODING, files: [await attach('notes.txt', 'text/plain', 'The check is in session.ts.\n')] };
    const requested = (await api('/runs', coding)).approval.terms;
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByRole('heading', { name: CODING.goal }).waitFor();
    await review();
    const terms = await page.locator('.swarm-card').first().textContent();
    check(
      ['acme/shop', '#42', '$1.00', 'hour', 'Standard'].every((text) => terms?.includes(text)),
      'the approval shows the repository, issue, limit, time limit and privacy',
    );
    check(
      ['Base commit', requested.repository.baseSha, 'Checks requested', requested.acceptanceChecks].every((text) =>
        terms?.includes(text),
      ),
      'the approval shows the exact base commit and the checks requested of the coding agent',
    );
    check(
      ['Token limit', '500,000 tokens', 'Tool call limit', '200 tool calls'].every((text) => terms?.includes(text)),
      'the approval shows the token and tool call limits',
    );
    await shoot('swarm-approval');
    await pressed('Approve');
    await page.getByText('Approved. Tell your agent', { exact: false }).waitFor();
    const asked = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith('/swarm/approvals'));
    await page.reload();
    check(
      new URL((await asked).url()).searchParams.get('limit') === '50',
      'the page asks for as many approvals as the gateway gives at once',
    );
    await page.getByRole('heading', { name: 'Approved, waiting for your agent to start' }).waitFor();
    check(
      (await page.getByRole('heading', { name: CODING.goal }).isVisible()) &&
        (await stopAllButton().isVisible()) &&
        (await page.getByRole('button', { name: 'Stop everything' }).count()) === 0,
      'an approval no agent used yet stays in sight, with one stop control on the page',
    );
    await shoot('swarm-approved');
    const controls = '**/console/api/v1/swarm/controls';
    await page.route(controls, (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }),
    );
    await page.reload();
    await page.getByText('could not check whether Swarm is stopped', { exact: false }).waitFor();
    check(
      await stopAllButton().isVisible(),
      'stopping stays on offer, with the failure shown, when its state cannot be read',
    );
    await shoot('swarm-controls-unread', ['light']);
    await page.unroute(controls);
    const { runId } = (await api('/runs', coding)).run;

    const refused = { ...RESEARCH, idempotencyKey: 'declined', goal: 'Read the whole internet' };
    await api('/runs', refused);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await review();
    await page.getByRole('button', { name: 'Decline' }).click();
    await page.getByText('Declined. This request starts nothing.', { exact: false }).waitFor();
    check((await api('/runs', refused)).error === 'approval_denied', 'a declined request starts nothing');

    // A second request, and a run with a question by now: both wait for the person.
    await api('/runs', RESEARCH);
    // The gateway trusts what it knows of a run for two seconds.
    await page.waitForTimeout(2_500);
    await page.reload();
    await page.getByRole('heading', { name: RESEARCH.goal }).waitFor();
    await page.getByRole('heading', { name: 'Needs you' }).waitFor();
    const groups = await page.locator('main .swarm-group-head h2').allTextContents();
    check(
      groups.join() === 'Waiting for your approval,Needs you',
      `runs that need the person come first (${groups.join(', ')})`,
    );
    await shoot('swarm-list');
    await review();
    await page.getByRole('button', { name: 'Approve' }).click();
    await page.getByText('Approved. Tell your agent', { exact: false }).waitFor();

    // The run page follows events, answers and raises the limit without leaving it.
    await page.getByRole('link', { name: CODING.goal }).click();
    await page.getByText('Open a draft pull request with this fix').first().waitFor();
    const amounts = await page.locator('.swarm-amounts').first().textContent();
    check(
      ['of 500,000', 'of 200'].every((text) => amounts?.includes(text)),
      'the run shows how much of the token and tool call limits is used',
    );
    await part('Agents');
    for (const output of await page.getByText('Output', { exact: true }).all()) await output.click();
    check(
      (await page.evaluate(() => window.__injected === undefined && !document.querySelector('main img, main b'))) &&
        (await page.locator('.swarm-output').first().textContent())?.includes('<b>not markup</b>'),
      'what an agent wrote is shown as text, never as markup',
    );
    await part(/^Changes/);
    const diff = page.locator('.swarm-diff').first();
    check(
      await diff.evaluate(
        (box) => box.scrollWidth > box.clientWidth && box.getBoundingClientRect().right <= innerWidth,
      ),
      'a long diff line scrolls inside its box on a phone',
    );
    await shoot('swarm-run-question');

    // Nothing is read before the person opens the section, and nothing while nobody looks.
    let reads = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/output')) reads += 1;
    });
    await part('Timeline');
    await page.waitForTimeout(1_500);
    check(reads === 0, 'no output is read before the section is opened');
    await pressed('Live output of');
    const output = page.locator('.swarm-output[aria-label^="Live output"]');
    await output.getByText('not markup', { exact: false }).waitFor();
    check(
      await page.evaluate(() => window.__injected === undefined && !document.querySelector('main img, main b')),
      'live output is shown as text, never as markup',
    );
    const atEnd = () => output.evaluate((box) => box.scrollHeight - box.scrollTop - box.clientHeight < 8);
    await page.getByText('step 1', { exact: false }).first().waitFor({ timeout: 15_000 });
    check(await atEnd(), 'the newest line is followed');
    await output.evaluate((box) => {
      box.scrollTop = 0;
    });
    await page.getByRole('button', { name: 'Latest' }).waitFor();
    const before = reads;
    await page.waitForTimeout(6_000);
    check(reads > before && !(await atEnd()), 'reading goes on without moving a person who scrolled up');
    await shoot('swarm-run-live');
    await pressed('Latest');
    check(await atEnd(), '“Latest” returns to the newest line');
    const hide = (state) =>
      page.evaluate((value) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    await hide('hidden');
    await page.waitForTimeout(500);
    const hidden = reads;
    await page.waitForTimeout(6_000);
    check(reads === hidden, 'a hidden tab reads nothing');
    await hide('visible');
    await page.waitForTimeout(1_000);
    check(reads > hidden, 'and goes on when it is shown');
    await pressed('Live output of');
    await page.waitForTimeout(500);
    const closed = reads;
    await page.waitForTimeout(6_000);
    check(reads === closed, 'a closed section reads nothing');

    // A preview: announced on the run and in the list, opened in a new tab, closed by the person.
    const runUrl = page.url().split('?')[0]; // without the open tab, which the address also names
    await part(/^Preview/);
    await pane().getByText('May open a private preview for you.', { exact: false }).waitFor();
    gateway.stdin.write('preview\n');
    await pane().getByText('The preview is ready').first().waitFor({ timeout: 15_000 });
    check(
      await pane().getByText('Do not enter passwords.', { exact: false }).isVisible(),
      'an open preview comes with its warning',
    );
    await shoot('swarm-run-preview');
    await tabTo('Open preview');
    await context.route('https://open.preview-smoke.test/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><h1>Preview entry</h1>' }),
    );
    const [tab] = await Promise.all([context.waitForEvent('page'), page.keyboard.press('Enter')]);
    // The link alone goes nowhere: the person says once more that they want to enter the app.
    const enter = tab.getByRole('button', { name: 'Open preview' });
    await enter.waitFor({ timeout: 15_000 });
    check(new URL(tab.url()).host !== 'open.preview-smoke.test', 'the preview is entered only after a press');
    await enter.focus();
    await tab.keyboard.press('Enter');
    await tab.getByRole('heading', { name: 'Preview entry' }).waitFor({ timeout: 15_000 });
    const handed = new URL(tab.url());
    const parameters = new URLSearchParams(handed.hash.slice(1));
    check(
      handed.host === 'open.preview-smoke.test' && parameters.get('app') && parameters.get('grant'),
      '“Open preview” hands a new tab over to the preview domain',
    );
    check(await tab.evaluate(() => window.opener === null), 'the preview tab cannot reach the console');
    await tab.close();
    await page
      .locator('#sidenav a', { hasText: 'Sessions' })
      .first()
      .evaluate((link) => link.click());
    await page.getByText('Preview open', { exact: true }).waitFor({ timeout: 15_000 });
    await shoot('swarm-list-preview');
    await page.goto(`${runUrl}/preview/unknown`);
    await page.getByRole('button', { name: 'Open preview' }).click();
    await page.getByRole('button', { name: 'Try again' }).waitFor();
    check(
      await page.getByText('This preview is closed', { exact: false }).isVisible(),
      'a preview that cannot be opened says why',
    );
    await shoot('swarm-preview-closed');
    await page.goto(runUrl);
    await part(/^Preview/);
    await page.getByRole('link', { name: 'Open preview' }).waitFor();
    await pressed('Close preview');
    await pane().getByText('Close any preview tabs you have open.', { exact: false }).first().waitFor();
    await page.getByRole('link', { name: 'Open preview' }).waitFor({ state: 'detached', timeout: 15_000 });
    check(true, 'a closed preview offers no way in');
    // The steps above made many of the 30 management changes an owner gets per clock minute, and
    // what follows makes more: go on in a fresh minute, or the approval is refused now and then.
    await page.waitForTimeout(60_000 - (Date.now() % 60_000) + 1000);
    await pressed('Approve');
    await page.getByLabel('New limit in dollars').filter({ visible: true }).first().waitFor();
    await page.getByText('The next step could cost more', { exact: false }).waitFor();
    await shoot('swarm-run-budget');
    await pressed('Raise the limit to $2.00');
    await page.getByText('The limit is now $2.00.').waitFor();
    await page.getByText('Working', { exact: true }).first().waitFor();

    // An outage: the page keeps what it had, says so, and continues without a gap or a double.
    const events = '**/console/api/v1/swarm/runs/*/events*';
    await page.route(events, (route) => route.abort());
    await page.getByText('Reconnecting…').waitFor({ timeout: 15_000 });
    check((await page.locator('.swarm-event').count()) > 5, 'a lost connection keeps the timeline');
    await shoot('swarm-run-reconnecting');
    await page.unroute(events);
    await page.getByRole('button', { name: 'Try now' }).click();
    await page.getByText('Reconnecting…').waitFor({ state: 'detached' });
    // A request that is never answered must not pass for a live connection.
    const givenUp = page.waitForEvent('requestfailed', {
      predicate: (request) => request.url().includes('/events'),
      timeout: 40_000,
    });
    await page.route(events, () => undefined);
    await page.getByText('Reconnecting…').waitFor({ timeout: 40_000 });
    await givenUp;
    check(true, 'a read that hangs is given up and shown as reconnecting');
    gateway.stdin.write('continue\n');
    await page.unroute(events);
    await page.getByRole('button', { name: 'Try now' }).click();
    await part('Chat');
    await page.getByRole('link', { name: 'Open the draft pull request' }).waitFor({ timeout: 15_000 });
    const rows = await page.locator('.swarm-event').evaluateAll((all) => all.map((row) => Number(row.dataset.seq)));
    const { events: log } = await api(`/runs/${runId}/events?limit=100`);
    check(
      new Set(rows).size === rows.length &&
        // A run that takes over the state its agent just reached is one step, not two.
        log.every(({ seq, type }) => rows.includes(seq) || (type === 'run.state' && rows.includes(seq - 1))),
      `after reconnecting the timeline holds each step of the ${log.length} events once`,
    );
    const link = page.getByRole('link', { name: 'Open the draft pull request' });
    check(
      (await link.getAttribute('href')) === 'https://github.com/acme/shop/pull/7' &&
        (await link.getAttribute('rel')) === 'noopener noreferrer',
      'the result links the draft pull request',
    );
    // The files of the run: each can be downloaded, and what is text opens in place, by keyboard.
    const files = page.getByRole('region', { name: 'Files' });
    await part('Files');
    await files.getByText('main-patch-1.patch').waitFor({ timeout: 45_000 });
    check(
      (await files.textContent())?.includes('then they are deleted') && (await files.locator('li').count()) === 4,
      'the run lists its files and says until when they stay',
    );
    // The runtime's log can expire while the gateway still has a summary and files. Keep the
    // normal signed-in requests to the local gateway, replacing only the expired events response.
    await page.route(events, (route) => route.fulfill({ status: 410, json: { error: 'expired' } }));
    await page.reload();
    await part('Timeline');
    await page.getByText('The activity log has expired.', { exact: false }).waitFor();
    await part('Chat');
    await link.waitFor();
    const linked = await link.isVisible();
    await part('Files');
    await files.getByText('main-patch-1.patch').waitFor();
    check(
      linked && !(await page.locator('.swarm-event').count()),
      'an expired log leaves authorized results and files readable',
    );
    const summaryOf = `**/console/api/v1/swarm/runs/${runId}`;
    await page.route(summaryOf, (route) => route.fulfill({ status: 403, json: { error: 'insufficient_scope' } }));
    await page.reload();
    await page.getByText('Sign in again to see this run.').waitFor();
    check(!(await link.count()) && !(await files.count()), 'the summary still needs permission when events expire');
    await page.unroute(summaryOf);
    await page.unroute(events);
    await page.reload();
    await part('Files');
    await files.getByText('main-patch-1.patch').waitFor();
    // The attached file ends with its upload, a day from now, and not with the run a month later.
    const times = (scope) =>
      scope.locator('time').evaluateAll((all) => all.map((time) => Date.parse(time.dateTime) - Date.now()));
    const DAY = 86_400_000;
    const [stays] = await times(files.locator('p', { hasText: 'then they are deleted' }));
    const [ends] = await times(files.locator('li', { hasText: 'notes.txt' }));
    check(
      stays > 29 * DAY &&
        ends > 0 &&
        ends <= DAY &&
        (await files.getByText('If a file shows its own time, that time counts.', { exact: false }).isVisible()),
      'an attached file shows its own, earlier time',
    );
    await pressed('Delete saved content');
    const kept = files.locator('.confirm-panel li', { hasText: 'notes.txt' });
    check(
      (await kept.textContent())?.startsWith('Kept') && Math.abs((await times(kept))[0] - ends) < 60_000,
      'the confirmation says until when the attached file stays',
    );
    await shoot('swarm-files-attached-confirm');
    await page.keyboard.press('Escape');
    await pressedName('Open main-patch-1.patch');
    await files.locator('.swarm-diff .diff-add').first().waitFor();
    check(
      await page.getByRole('button', { name: 'Close main-patch-1.patch' }).isVisible(),
      'the patch opens as a diff',
    );
    await pressedName('Open main-test-report-1');
    const report = files.getByLabel('Content of main-test-report-1', { exact: false });
    check(
      (await report.textContent())?.includes('<b>not markup</b>') &&
        (await page.evaluate(() => window.__injected === undefined && !document.querySelector('main img, main b'))),
      'the content of a file is shown as text, never as markup',
    );
    const logFile = files.locator('li', { hasText: 'main-log-1' });
    check(
      (await logFile.getByText('too large to show here', { exact: false }).isVisible()) &&
        (await logFile.getByRole('button', { name: 'Open' }).count()) === 0,
      'a large file is only downloaded, and says so',
    );
    const saved = page.waitForEvent('download');
    await pressedName('Download main-patch-1.patch');
    const download = await saved;
    check(
      download.suggestedFilename() === 'main-patch-1.patch' &&
        readFileSync(await download.path(), 'utf8').startsWith('diff --git'),
      'a file downloads under its own name',
    );
    await shoot('swarm-run-result');
    // The cost can settle after the end; the budget follows it.
    const resultOf = '**/console/api/v1/swarm/runs/*/result';
    const ended = await api(`/runs/${runId}/result`);
    await part('Chat');
    const reportReady = page.waitForEvent('download');
    await pressed('Download report (JSON)');
    const exported = await reportReady;
    const specText = readFileSync(await exported.path(), 'utf8');
    const spec = JSON.parse(specText);
    const figures = Object.fromEntries(
      spec.blocks.find((b) => b.type === 'stats').items.map((i) => [i.label, i.value]),
    );
    check(
      exported.suggestedFilename() === 'swarm-report.json' &&
        figures.Assignments === String(ended.assignments.length) &&
        figures['Outputs available'] === '3' &&
        ![runId, 'notes.txt', 'main-patch-1.patch', 'https://'].some((text) => specText.includes(text)),
      'the optional report contains the current counts without links, file names or run identity',
    );
    check(ended.filesUrl === `${runUrl}/files`, 'the browser link contains only the run path');
    await page.goto(ended.filesUrl);
    await files.getByText('main-patch-1.patch').waitFor();
    const zipped = page.waitForEvent('download');
    await pressed('Download outputs as ZIP');
    const archive = await zipped;
    const zipBytes = readFileSync(await archive.path());
    check(
      archive.suggestedFilename() === 'swarm-outputs.zip' &&
        zipBytes.readUInt32LE(0) === 0x04034b50 &&
        zipBytes.includes('main-patch-1.patch') &&
        zipBytes.includes('main-log-1') &&
        zipBytes.includes('main-test-report-1') &&
        !zipBytes.includes('notes.txt'),
      'the signed-in owner can download the three ready outputs together, without the input',
    );
    await shoot('swarm-files-link');
    await page.goto(runUrl);
    await part('Files');
    await files.getByText('main-patch-1.patch').waitFor();
    const sample = await api(`/runs/${runId}`);
    const settled = {
      ...ended,
      spendSettled: false,
      spend: {
        ...ended.spend,
        actualMicros: 1_230_000,
        modelMicros: 1_100_000,
        workspaceMicros: 130_000,
        heldMicros: 20_000,
        unknownMicros: 0,
      },
    };
    await page.route(resultOf, (route) => route.fulfill({ json: settled }));
    await page.goto(runUrl); // a reload would keep the open tab
    await page.getByText('Cost and run details').click();
    await page.locator('.swarm-amounts').getByText('$1.23', { exact: true }).waitFor();
    check(true, 'the budget of a finished run shows the cost that settled after its end');
    check(
      (await page.getByText('AI model $1.10, workspace $0.13.').isVisible()) &&
        (await page.getByText('up to $0.02 more may be counted', { exact: false }).isVisible()),
      'the cost names the model and the workspace apart, and what is not counted yet',
    );
    await shoot('swarm-run-workspace');
    await page.unroute(resultOf);
    const unlimited = { ...ended.spend, capMicros: null, remainingMicros: null };
    await page.route(resultOf, (route) => route.fulfill({ json: { ...ended, spend: unlimited, spendSettled: false } }));
    await page.goto(runUrl); // a reload would keep the open tab
    await page.getByText('Cost and run details').click();
    await page.locator('.swarm-amounts').getByText('No limit', { exact: true }).waitFor();
    check(
      (await page.locator('.swarm-meter').count()) === 0 &&
        (await page.getByText('The final cost is not known.').isVisible()),
      'a run without a limit shows no meter and never calls an unknown cost final',
    );
    await shoot('swarm-run-unlimited');
    await page.unroute(resultOf);

    // Pause, resume, and stop: only the last asks, once and in place.
    const second = (await api('/runs', RESEARCH)).run.runId;
    await page.goto(`${origin}/console/swarm`);
    await page.getByRole('heading', { name: 'Active' }).waitFor();
    check(await page.getByRole('heading', { name: 'Finished' }).isVisible(), 'finished runs come after active ones');
    await page.getByRole('link', { name: RESEARCH.goal }).click();
    await page.getByRole('button', { name: 'Pause' }).click();
    await page.getByRole('button', { name: 'Resume' }).waitFor();
    await page.getByRole('button', { name: 'Resume' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    // A pause its own agent asked for is still the person's to lift.
    await api(`/runs/${second}/commands`, { action: 'pause' });
    await page.getByRole('button', { name: 'Resume' }).waitFor({ timeout: 20_000 });
    check((await page.getByRole('button', { name: 'Pause' }).count()) === 0, 'a run its agent paused offers Resume');
    await page.getByRole('button', { name: 'Resume' }).click();
    await page.getByRole('button', { name: 'Pause' }).waitFor();
    // New directions go through the console to the gateway, by keyboard alone.
    await part('Chat');
    await page.getByRole('textbox', { name: 'Message the agent' }).focus();
    await page.keyboard.type('Leave out providers without a free plan.');
    await pressed('Send');
    await page.getByText('Sent. The agent reads it', { exact: false }).waitFor();
    const { events: steered } = await api(`/runs/${second}/events?limit=100`);
    check(
      steered.some(({ type, text }) => type === 'steer.accepted' && text === null),
      'the gateway took the directions from the console',
    );
    await page
      .getByRole('log', { name: 'Session messages' })
      .getByText('Leave out providers without a free plan.')
      .waitFor();
    await shoot('swarm-run-steer');
    // With several agents the composer also names a recipient: a long task title narrows with it.
    await page.locator('.swarm-compose-bar').evaluate((bar) => {
      const label = document.createElement('label');
      label.id = 'long-recipient';
      label.textContent = 'Send to ';
      const select = label.appendChild(document.createElement('select'));
      select.appendChild(new Option('Keep every receipt on the day it was paid, '.repeat(4)));
      bar.prepend(label);
    });
    await shoot('swarm-run-recipient', ['light']);
    await page.locator('#long-recipient').evaluate((label) => label.remove());
    await pressed('Stop this run');
    check(await focused('Keep it running'), 'a confirmation puts the focus on the way out');
    await shoot('swarm-run-confirm', ['light']);
    await page.keyboard.press('Escape');
    check(await focused('Stop this run'), 'Escape closes the confirmation and returns the focus');
    // A limit set while a run works leaves that run alone and offers to end it.
    await smokeSwarmGraph({ page, origin, check, shoot });
    await openSettings('?view=spending');
    await spending.getByLabel('Limit for each day, in dollars').fill('15');
    await pressed('Set to $15.00 a day');
    await spending.getByText('is still working under the terms it started with', { exact: false }).waitFor();
    await spending.locator('.swarm-meter').waitFor();
    check(
      (await spending.getByRole('button', { name: 'Stop this run' }).isVisible()) &&
        (await spending.locator('.swarm-meter').count()) === 1,
      'a new limit names the run that goes on, offers to stop it, and shows what is used of the day',
    );
    check(
      (await spending.getByRole('link', { name: 'Raise or remove on your account page' }).getAttribute('href')) ===
        `${issuer}/account/mcp/spending`,
      'raising or removing a limit leads to the account page',
    );
    await spending.getByLabel('Limit for each month, in dollars').fill('90');
    await pressed('Set to $90.00 a month');
    await spending.getByRole('button', { name: 'Lower to $45.00 a month' }).waitFor();
    check(
      (await spending.getByText('Left this month', { exact: true }).isVisible()) &&
        (await spending.locator('.swarm-meter').count()) === 2,
      'the month shows its limit, what is used of it and what is left',
    );
    await api('/limits/lower', { perMonthMicros: 30_000_000, clientId: 'smoke-agent' });
    await page.reload();
    const app = spending.getByRole('region', { name: 'Limits of app smoke-agent' });
    await app.getByText('$30.00', { exact: true }).waitFor();
    await app.locator('summary').click();
    await app.getByLabel('Limit for each month of app smoke-agent, in dollars').fill('25');
    await pressed('Lower to $25.00 a month for app smoke-agent');
    await app.getByText('$25.00', { exact: true }).waitFor();
    check((await api('/limits')).apps[0]?.perMonthMicros === 25_000_000, 'the person lowers the limit of one app');
    await shoot('swarm-spending');
    await page.goto(`${origin}/console/swarm`);
    // A Swarm stop made elsewhere (a chat, the CLI) is shown here, with the way back.
    await fetch(`${origin}/api/v1/swarm/controls/stop`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mint('swarm:read swarm:manage', 'smoke-person', { client: CLIENT, audience })}`,
      },
    });
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByText('Swarm is stopped: no new run can start.', { exact: true }).waitFor();
    await shoot('swarm-stopped');
    const { state } = await api(`/runs/${second}`);
    check(['cancelled', 'paused', 'active', 'recovering'].includes(state), `the stop reached the run (${state})`);
    // The page knows that Swarm is stopped; then its state cannot be read any more.
    await page.route(controls, (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }),
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByText('It was stopped when last checked', { exact: false }).waitFor();
    check(
      (await stopAllButton().isVisible()) &&
        !(await page.getByText('Swarm is stopped: no new run can start.').isVisible()),
      'an outdated stopped state never hides the stop button',
    );
    await shoot('swarm-stopped-unread', ['light']);
    await page.unroute(controls);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByRole('button', { name: 'Allow new runs again' }).click();
    await page.getByText('Agents can start new runs again without asking you.', { exact: false }).waitFor();

    // One app can be stopped while its token is still valid, and allowed again.
    await page.goto(`${origin}/console/swarm/${second}`);
    await page.getByRole('button', { name: 'Stop this app' }).waitFor();
    await pressed('Stop this app');
    check(await focused('Keep the app'), 'stopping an app asks once, with the focus on the way out');
    await shoot('swarm-app-confirm', ['light']);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await page.getByText('This app is stopped.', { exact: false }).waitFor();
    const again = { idempotencyKey: 'after-stop', goal: 'Start although the app is stopped' };
    check((await api('/runs', again)).error === 'app_stopped', 'a stopped app cannot start with its valid token');
    check((await api(`/runs/${runId}`)).goal === 'Deleted', 'a stopped app no longer reads its earlier runs');
    await page.goto(`${origin}/console/swarm`);
    await page.getByRole('heading', { name: 'Stopped apps' }).waitFor();
    await page.getByRole('link', { name: CODING.goal }).waitFor();
    check(await page.getByRole('link', { name: CODING.goal }).isVisible(), 'the person still sees those runs');
    await shoot('swarm-app-stopped');
    await pressed('Allow again');
    await page.getByText('This app can start runs again.', { exact: false }).waitFor();
    await page.getByRole('heading', { name: 'Stopped apps' }).waitFor({ state: 'detached' });

    // A private run with an attached file: its content has a deadline, and the person can delete it earlier.
    const summary = { ...PRIVATE, files: [await attach('sales.csv', 'text/csv', 'month,total\nMay,100\n')] };
    const direct = await api('/runs', summary);
    check(
      direct.status === 'started' && direct.message.includes('0.50 USD') && direct.run.spend.capMicros === 500_000,
      'a run that fits the limits starts at once, and the answer names its limit',
    );
    const third = direct.run.runId;
    await page.goto(`${origin}/console/swarm/${third}`);
    await part('Files');
    await files.getByText('sales.csv', { exact: true }).waitFor({ timeout: 45_000 });
    check(
      (await files.getByText('This run is private.', { exact: false }).isVisible()) &&
        (await files.getByRole('heading', { name: 'Attached to the run' }).isVisible()) &&
        (await files.getByText('It is not text', { exact: false }).isVisible()) &&
        (await files.getByText('Held back', { exact: true }).isVisible()),
      'a private run says until when its files stay, the attached ones too, and which one was held back',
    );
    await pressedName('Open sales.csv');
    await files.getByText('May,100', { exact: false }).waitFor();
    await shoot('swarm-files-private');
    const agents = page.getByRole('region', { name: 'Agents' });
    await part('Agents');
    await agents.getByText('Sources', { exact: true }).click();
    await agents.getByRole('link', { name: '<b>Sales report</b>' }).waitFor();
    check(
      (await agents.getByRole('link', { name: 'Not a web address' }).count()) === 0 &&
        (await agents.getByText('Not a web address', { exact: true }).isVisible()),
      'research sources are listed, and only web addresses are links',
    );
    await shoot('swarm-agent-sources');

    // The states between, as the gateway words them: still saving, unreadable list, a file gone meanwhile.
    const runOf = `**/console/api/v1/swarm/runs/${third}`;
    const withContent = (content) =>
      page.route(runOf, async (route) => {
        const answer = await route.fetch();
        const body = await answer.json();
        await route.fulfill({ response: answer, json: { ...body, content: { ...body.content, ...content } } });
      });
    await withContent({ state: 'collecting' });
    await page.route(resultOf, async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, json: { ...(await answer.json()), files: [] } });
    });
    await page.reload();
    await part('Files');
    await files.getByText('still being saved', { exact: false }).waitFor();
    check(
      !(await files.getByText('left no files').isVisible()),
      'files that are still being saved are not called absent',
    );
    const unlisted = page.getByRole('region', { name: 'Agents' });
    await part('Agents');
    await unlisted.getByText('Sources', { exact: true }).click();
    await unlisted.getByText('The files of this run are still being saved.').waitFor();
    check(true, 'sources that are still being saved are not called absent');
    await shoot('swarm-files-saving', ['light']);
    await page.unroute(runOf);
    await page.reload();
    await part('Files');
    await files.getByText('This run left no files.').waitFor();
    await page.unroute(resultOf);
    await page.route(resultOf, (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }),
    );
    await page.reload();
    await part('Files');
    await files.getByText('The files could not be listed.').waitFor();
    const agentsUnread = page.getByRole('region', { name: 'Agents' });
    await part('Agents');
    await agentsUnread.getByText('Sources', { exact: true }).click();
    await agentsUnread.getByRole('button', { name: 'Try again' }).waitFor();
    check(
      (await agentsUnread.getByText('Loading sources').count()) === 0,
      'sources of a result that cannot be read are not left loading',
    );
    await shoot('swarm-files-unread', ['light']);
    await page.unroute(resultOf);
    await part('Files');
    await files.getByRole('button', { name: 'Try again' }).click();
    await files.getByText('sales.csv', { exact: true }).waitFor();
    const fileOf = '**/console/api/v1/swarm/runs/*/files/*';
    await page.route(fileOf, (route) =>
      route.fulfill({ status: 410, contentType: 'application/json', body: '{"error":"content_deleted"}' }),
    );
    await page.getByRole('button', { name: 'Open sales.csv' }).click();
    await files.getByText('This file is no longer available', { exact: false }).waitFor();
    await page.unroute(fileOf);
    check(true, 'a file that went away is said to be gone');

    // Deleting asks once, says what goes and what stays, and reports each place as it is.
    await pressed('Delete saved content');
    check(await focused('Keep it'), 'deleting asks once, with the focus on the way out');
    const consequences = await files.locator('.confirm-panel').textContent();
    check(
      ['goal', 'results', 'attached', 'Kept', 'cost'].every((word) => consequences?.includes(word)),
      'the confirmation names what goes and what stays',
    );
    await shoot('swarm-files-confirm');
    await withContent({ state: 'deleting', availableUntil: null, runtimeDeletion: null });
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await files.getByText('Deleting the saved content', { exact: false }).waitFor();
    check(
      (await files.getByText('Not confirmed yet').isVisible()) && (await files.getByRole('button').count()) === 0,
      'nothing is called deleted before it is',
    );
    check(await focused('Deleting the saved content'), 'the focus follows from the button to the progress');
    await shoot('swarm-files-deleting');
    await page.unroute(runOf);
    await files.getByText('The saved content of this run was deleted.').waitFor({ timeout: 45_000 });
    await files.getByText('That service reports that nothing is left.').waitFor();
    await part('Timeline');
    const logGone = await page.getByText('The activity log of this run was deleted.').isVisible();
    await part('Files');
    check(
      (await page.getByRole('heading', { name: 'Run with deleted content', level: 1 }).isVisible()) &&
        logGone &&
        !(await page.getByText('Reconnecting…').isVisible()),
      'a deleted run says what is gone and what it cost',
    );
    check(
      (await page.getByText('Deletion requested.', { exact: false }).count()) === 0 &&
        (await files.getByText('Files you attached', { exact: false }).count()) === 0,
      'a deleted private run no longer says that its deletion was requested, nor that attached files stay',
    );
    await shoot('swarm-files-deleted');
    await withContent({
      state: 'deleted',
      runtimeDeletion: {
        at: Date.now(),
        areas: {
          snapshots: { state: 'retained', until: Date.now() + 3_600_000 },
          files: { state: 'failed', until: null },
        },
        confirmed: false,
      },
    });
    await page.reload();
    await part('Files');
    await files.getByText('Not all deleted yet').waitFor();
    check(
      await files.getByText('deleted here, but not everywhere yet').isVisible(),
      'a deletion that is not complete never reads as complete',
    );
    await shoot('swarm-files-partly', ['light']);
    await page.unroute(runOf);

    // Older runs are added below the newest ones.
    const list = '**/console/api/v1/swarm/runs?*';
    await page.route(list, (route) => {
      const { searchParams } = new URL(route.request().url());
      const offset = Number(searchParams.get('offset') ?? 0);
      const runs = Array.from({ length: offset ? 3 : 50 }, (_, index) => ({
        ...sample,
        runId: `older-${offset + index}`,
        goal: `Older run ${offset + index}`,
      }));
      return route.fulfill({ json: { runs } });
    });
    await page.goto(`${origin}/console/swarm`);
    await page.getByRole('link', { name: 'Older run 49' }).waitFor();
    await pressed('Show older runs');
    await page.getByRole('link', { name: 'Older run 52' }).waitFor();
    check(
      (await page.getByRole('link', { name: 'Older run 0', exact: true }).isVisible()) &&
        (await page.getByRole('button', { name: 'Show older runs' }).count()) === 0,
      'older runs are added to the list until there are none left',
    );
    await page.unroute(list);

    // Deleting a run that is not private leaves the attached file, and the page says so.
    await page.goto(`${origin}/console/swarm/${runId}`);
    await part('Files');
    await files.getByText('notes.txt', { exact: true }).waitFor();
    await pressed('Delete saved content');
    check(await focused('Keep it'), 'deleting such a run asks once too');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await files.getByText('The saved content of this run was deleted.').waitFor({ timeout: 45_000 });
    check(
      (await files.getByText('Files you attached', { exact: true }).isVisible()) &&
        (await files.getByText('Kept until their own time is over', { exact: true }).isVisible()) &&
        (await page.getByText('Deletion requested.', { exact: false }).count()) === 0,
      'a deleted run says that the attached files stay, and no longer that its deletion was requested',
    );
    await shoot('swarm-files-deleted-attached');
    await page.reload();
    await part('Files');
    await files.getByText('Files you attached, if any', { exact: true }).waitFor();

    // A run of several linked tasks: what each one does, waits for and cost, and what needs the person.
    const team = (await api('/runs', LINKED)).run.runId;
    await page.goto(`${origin}/console/swarm/${team}`);
    const tasks = page.getByRole('region', { name: 'Tasks' });
    const cardOf = (issue) => tasks.locator('.swarm-tasks > li', { hasText: new RegExp(`^#${issue} `) });
    const counts = () => tasks.locator('.swarm-counts > li').allTextContents();
    await part(/^Tasks/);
    await cardOf(16).getByText('Working', { exact: true }).waitFor({ timeout: 20_000 });
    const countsNow = (await counts()).join();
    check(
      countsNow === '1 needs you,1 working,3 waiting,1 failed,2 blocked,1 finished',
      `the page counts the tasks by state, the ones that need the person first (${countsNow})`,
    );
    const texts = await Promise.all([12, 13, 14, 15, 16, 17, 18, 19, 20].map((issue) => cardOf(issue).textContent()));
    const expected = [
      ['Done', 'Open the draft pull request', 'Metered $0.12'],
      ['Failed', 'The agent stopped making progress.', 'Metered $0.08'],
      ['Needs your answer', 'at the top of this page', 'Metered $0.00'],
      ['Waiting', 'Waiting for money.'],
      ['Working', 'Metered $0.04'],
      ['Waiting', 'Waiting for its turn.'],
      ['Blocked', '#13 Import the old price list'],
      ['Blocked', '#13 Import the old price list'],
      ['Waiting', 'Waiting for #16 Translate'],
    ];
    const wrong = expected.flatMap((words, index) => words.filter((word) => !texts[index].includes(word)));
    check(wrong.length === 0, `each task says its state, why it waits and its cost (${wrong.join('; ') || 'all'})`);
    const needs = page.getByRole('region', { name: 'What it needs from you' });
    check(
      (await needs.getByRole('link', { name: '#14 Remove the unused discount codes' }).isVisible()) &&
        !(await needs.getByLabel('New limit in dollars').isVisible()),
      'a question names its task, and money is not asked for while other tasks may leave some',
    );
    check(
      (await needs.getByRole('button', { name: 'Approve: #14 Remove the unused discount codes' }).isVisible()) &&
        (await needs.getByRole('button', { name: 'Decline: #14 Remove the unused discount codes' }).isVisible()),
      'each answer is named after the task it is for',
    );
    await shoot('swarm-tasks');
    await cardOf(16).getByText('Messages', { exact: true }).click();
    await cardOf(16).getByText('Call it <b>checkout</b> everywhere.', { exact: true }).waitFor();
    check(
      (await cardOf(16).textContent()).includes('Finding from #16') &&
        (await page.evaluate(() => !document.querySelector('main b'))),
      'the detail of a task shows what it told others, as text',
    );
    await shoot('swarm-task-messages');
    await cardOf(16).getByText('Messages', { exact: true }).click();
    // The link in blocked work leads to what failed, by keyboard alone.
    await cardOf(19).getByRole('link', { name: '#13 Import' }).focus();
    await page.keyboard.press('Enter');
    const reached = await page
      .waitForFunction(() => document.activeElement?.id === 'task-issue-13', undefined, { timeout: 3_000 })
      .then(
        () => true,
        () => false,
      );
    const top = await cardOf(13).evaluate((card) => card.getBoundingClientRect().top);
    const bar = await page.locator('.topbar').evaluate((header) => header.getBoundingClientRect().bottom);
    check(reached && top >= bar && top < 844, 'a link to another task moves the focus there, below the top bar');
    await tabTo('#14 Remove the unused discount codes');
    const timeline = page.getByRole('region', { name: 'Timeline' });
    await part('Timeline');
    await timeline.getByLabel('Show').selectOption({ label: '#13 Import the old price list' });
    check(
      (await timeline.locator('.swarm-event').count()) === 3 &&
        !(await timeline.getByText('discount codes nobody used', { exact: false }).isVisible()),
      'the timeline can follow one task alone',
    );
    await timeline.getByLabel('Show').selectOption('');
    await page.goto(`${origin}/console/swarm`);
    await page.getByRole('heading', { name: 'Needs you' }).waitFor();
    check(
      await page.getByText('1 of 9 tasks finished').isVisible(),
      'a run is listed as needing the person while its other tasks work',
    );
    await shoot('swarm-tasks-list');

    // An answer of an older or newer runtime: fields missing, added, and a state nobody knows yet.
    const teamOf = `**/console/api/v1/swarm/runs/${team}`;
    await page.route(teamOf, async (route) => {
      const answer = await route.fetch();
      const body = await answer.json();
      const assignments = body.assignments.map(({ dependsOn, effects, actualMicros, ...rest }, index) =>
        index === 0 ? { ...rest, state: 'dreaming', mood: { of: 'the day' } } : rest,
      );
      await route.fulfill({ response: answer, json: { ...body, assignments, weather: 'fine' } });
    });
    await page.goto(`${origin}/console/swarm/${team}`);
    await part(/^Tasks/);
    await cardOf(12).getByText('Unknown', { exact: true }).waitFor();
    check(
      (await tasks.locator('.swarm-tasks > li').count()) === 9 && !/Cost:|Metered /.test(await tasks.textContent()),
      'fields that are missing or new leave the page whole, and no cost is made up',
    );
    await shoot('swarm-tasks-other-version', ['light']);
    await page.unroute(teamOf);

    // A run that is being stopped, or that ended with its runtime lost: the last known task states ask for nothing.
    for (const [facts, words] of [
      [{ cancelRequested: true }, '5 stopping,1 failed,2 blocked,1 finished'],
      [{ finished: true, state: 'failed' }, '1 failed,2 blocked,5 not finished,1 finished'],
    ]) {
      await page.route(teamOf, async (route) => {
        const answer = await route.fetch();
        await route.fulfill({ response: answer, json: { ...(await answer.json()), ...facts } });
      });
      await page.reload();
      await part(/^Tasks/);
      await cardOf(16).waitFor();
      const shown = (await counts()).join();
      check(
        shown === words && !(await needs.isVisible()),
        `a run that is ending asks for nothing and claims no work (${shown})`,
      );
      await shoot(facts.finished ? 'swarm-tasks-lost' : 'swarm-tasks-stopping');
      await page.unroute(teamOf);
    }
    await page.reload();
    await part(/^Tasks/);

    // Once nothing else works, the question and the money both wait for the person, on this page.
    await cardOf(16).getByText('Working', { exact: true }).waitFor();
    gateway.stdin.write('continue\n');
    await needs.getByLabel('New limit in dollars').waitFor({ timeout: 20_000 });
    check(
      (await counts())[0] === '2 need you' &&
        (await needs.getByRole('link', { name: '#15 Rewrite the search' }).isVisible()) &&
        (await cardOf(15).textContent()).includes('It goes on when you raise the limit.'),
      'money is asked for, with the task that needs it, once no other task can leave any',
    );
    await shoot('swarm-tasks-needs');
    await pressed('Approve');
    await cardOf(14).getByText('Done', { exact: true }).waitFor({ timeout: 20_000 });
    await pressed('Raise the limit to $1.00');
    await part('Chat');
    await page.getByRole('heading', { name: 'Result' }).waitFor({ timeout: 30_000 });
    const [metered, ...costs] = await page.evaluate(() => [
      [...document.querySelectorAll('.swarm-amount-name')].find((name) => name.textContent === 'Metered')
        .nextElementSibling.textContent,
      ...[...document.querySelectorAll('.swarm-tasks > li')].map(
        (card) => card.textContent.match(/Metered (\$[\d.]+)/)[1],
      ),
    ]);
    const micros = (amount) => Math.round(Number(amount.slice(1)) * 1_000_000);
    check(
      costs.length === 9 && costs.reduce((sum, cost) => sum + micros(cost), 0) === micros(metered),
      `the metered task costs add up to the measured run cost (${metered})`,
    );
    check(
      (await page.getByRole('region', { name: 'Result' }).locator('li').count()) === 6 &&
        (await page.getByRole('link', { name: 'Open the draft pull request' }).count()) === 1,
      'the result holds what the tasks wrote, and each draft is linked once',
    );
    await shoot('swarm-tasks-result');

    // Several issues handed over at once: the plan before any spending, stopping one, and what came of each.
    await api('/runs', HANDED_OVER);
    await page.goto(`${origin}/console/swarm`);
    await page.getByRole('heading', { name: HANDED_OVER.goal }).waitFor();
    await review();
    const offered = await page.locator('.swarm-card', { hasText: HANDED_OVER.goal }).first().textContent();
    const planned = [
      '#30 "The cart forgets its items"',
      '#32 "Print the receipt", after #31',
      'Up to 3 draft pull requests, one for each issue',
      'A closing review reads all results at the end.',
      'Spending limit: 2.00 USD for everything together.',
    ];
    const unsaid = planned.filter((text) => !offered.includes(text));
    check(
      unsaid.length === 0 && (await page.locator('main b').count()) === 0,
      `the approval shows the whole plan, with issue titles as plain text (${unsaid.join('; ') || 'all'})`,
    );
    await shoot('swarm-several-approval');
    await pressed('Approve');
    await page.getByText('Approved. Tell your agent', { exact: false }).waitFor();
    const several = (await api('/runs', HANDED_OVER)).run.runId;
    await page.goto(`${origin}/console/swarm/${several}`);
    await part(/^Tasks/);
    await cardOf(30).getByText('Done', { exact: true }).waitFor({ timeout: 20_000 });
    await cardOf(31).getByText('Working', { exact: true }).waitFor({ timeout: 20_000 });
    await part('Chat');
    const plan = await page.getByRole('region', { name: 'Plan' }).textContent();
    await part(/^Tasks/);
    await page.getByText('Cost and run details').click();
    check(
      plan.includes(planned[1]) &&
        (await page.getByText('of the limit is kept for the closing review', { exact: false }).isVisible()),
      'the run shows its plan and what is kept for the closing review',
    );
    await shoot('swarm-several');
    const issueIndex = tasks.getByRole('list', { name: 'Jump to an issue' });
    check(
      (await issueIndex.getByRole('link').count()) === 3 &&
        (await issueIndex.getByRole('link', { name: '#30 Done · Draft PR' }).isVisible()) &&
        (await issueIndex.getByRole('link', { name: '#31 Working' }).isVisible()),
      'the issue index shows drafts and active issues without opening each agent',
    );
    await issueIndex.getByRole('link', { name: '#32 Waiting' }).focus();
    await page.keyboard.press('Enter');
    check(
      await cardOf(32).evaluate((card) => card === document.activeElement),
      'the index leads to an issue waiting for another by keyboard',
    );
    await pressed('Stop issue #31');
    await cardOf(31).getByText('this does not start: #32', { exact: false }).waitFor();
    check(await focused('Keep it running'), 'stopping one issue asks first, with the harmless answer in focus');
    await shoot('swarm-several-stop');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    const outcome = page.getByRole('region', { name: 'Result' });
    await part('Chat');
    await outcome.getByText('1 of 3 issues finished.', { exact: false }).waitFor({ timeout: 30_000 });
    const came = await outcome.textContent();
    check(
      ['Review its draft pull request.', 'It was stopped.'].every((text) => came.includes(text)),
      'after one issue was stopped, the result says what came of each issue and what to do next',
    );
    await shoot('swarm-several-result');

    // What has not started changes its place, by keyboard alone, and only where it may.
    await api('/runs', IN_ORDER);
    await page.goto(`${origin}/console/swarm`);
    await page.getByRole('heading', { name: IN_ORDER.goal }).waitFor();
    await review();
    await pressed('Approve');
    await page.getByText('Approved. Tell your agent', { exact: false }).waitFor();
    const ordered = (await api('/runs', IN_ORDER)).run.runId;
    await page.goto(`${origin}/console/swarm/${ordered}`);
    await part(/^Tasks/);
    await cardOf(40).getByText('Working', { exact: true }).waitFor({ timeout: 20_000 });
    const offers = async () =>
      (await tasks.getByRole('button', { name: /^Move/ }).evaluateAll((all) => all.map((one) => one.ariaLabel))).join();
    const placeOf = (list) =>
      page.waitForFunction(
        (wanted) =>
          [...document.querySelectorAll('.swarm-tasks > li')]
            .map((one) => /^#(\d+) /.exec(one.textContent)?.[1])
            .filter(Boolean)
            .join() === wanted,
        list,
        { timeout: 10_000 },
      );
    check(
      (await offers()) === 'Move up issue #42,Move to the end issue #42,Move up issue #43',
      'only work that has not started can be moved, and never past work it is linked to',
    );
    await shoot('swarm-order');
    await pressedName('Move up issue #42');
    await placeOf('40,42,41,43');
    await page.getByText('Issue #42 now comes before issue #41. Nothing was started by this.').waitFor();
    check(await focused('#42 '), 'a moved issue keeps the keyboard focus in its new place');
    check(
      (await cardOf(42).getByText('Output', { exact: true }).count()) === 0,
      'a moved issue that never started shows no output',
    );
    await shoot('swarm-order-moved');
    await pressedName('Move to the end issue #42');
    await placeOf('40,41,43,42');
    await page.getByText('Issue #42 is now last. Nothing was started by this.').waitFor();
    // The run answers a move to where the work already is without a change. Someone else's later move is not this one's.
    await focused('#42 ');
    const commands = `**/api/v1/swarm/runs/${ordered}/commands`;
    await page.route(commands, async (route) => route.fulfill({ json: await api(`/runs/${ordered}`) }));
    await pressedName('Move up issue #42');
    check(await focused('#42 '), 'a move that changes nothing gives the focus back too');
    await page.unroute(commands);
    await page.evaluate(() => document.activeElement?.blur());
    await api(`/runs/${ordered}/commands`, { action: 'move_issue', issue: 42, before: 43 });
    await placeOf('40,41,42,43');
    check(
      await page.evaluate(() => document.activeElement === document.body),
      'a move made elsewhere does not take the focus',
    );
    const { assignments } = await api(`/runs/${ordered}`);
    check(
      assignments.filter(({ state }) => state === 'running').length === 1,
      'moving issues says what changed and starts nothing',
    );
    await api(`/runs/${ordered}/commands`, { action: 'stop_issue', issue: 41 });
    gateway.stdin.write('continue\n');
    await cardOf(42).getByText('Working', { exact: true }).waitFor({ timeout: 20_000 });
    await cardOf(42).getByText('Output', { exact: true }).click();
    const wrote = await cardOf(42).locator('.swarm-output').textContent();
    check(
      wrote.includes('Comparing the first two providers.') && !wrote.includes('Moved'),
      `a moved issue that started shows only what its agent wrote (${wrote})`,
    );
    await api(`/runs/${ordered}/commands`, { action: 'cancel' });

    // A person with no rule yet: everything about work that GitHub events start.
    await smokeSwarmTriggers({ page, context, origin, secret: webhookSecret, check, shoot, signIn });
    await context.clearCookies();
    await signIn();

    // Losing access is said, not shown as an old page that looks live.
    await page.goto(`${origin}/console/swarm/${runId}`);
    await page.getByRole('heading', { name: 'Result' }).waitFor();
    await page.route(events, (route) =>
      route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"insufficient_scope"}' }),
    );
    await page.reload();
    await page.getByText('Sign in again to see this run.').waitFor();
    await page.unroute(events);
    await context.clearCookies();
    await page.reload();
    await page.getByRole('heading', { name: 'Sign in to your console' }).waitFor();
    check(true, 'a lost permission and a lost session both ask to sign in again');

    const violations = await page.evaluate(() => window.__violations);
    check(violations.length === 0, `no CSP violation on the Swarm pages (${violations.join('; ') || 'none'})`);
    check(pageErrors.length === 0, `no page error on the Swarm pages (${pageErrors.join('; ') || 'none'})`);
  } finally {
    await browser?.close().catch(() => undefined);
    gateway.kill('SIGTERM');
    rmSync(work, { recursive: true, force: true });
  }
}
