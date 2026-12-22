// The Swarm part of console-smoke.mjs: drives the Swarm pages in a real browser, at phone to desktop
// widths, by keyboard and in dark mode, against the real gateway app over scripted agents.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const WIDTHS = [390, 768, 1024, 1440];
const CLIENT = 'smoke-console';
const root = resolve(import.meta.dirname, '..');

const CODING = {
  idempotencyKey: 'fix-login',
  goal: 'Fix sessions that stay signed in one second too long',
  instructions: 'Find the off-by-one in the session check, fix it and add a test.',
  profile: 'coding',
  capMicros: 1_000_000,
  repository: { repository: 'acme/shop', issue: 42 },
};
const RESEARCH = { idempotencyKey: 'compare', goal: 'Compare three billing providers for a small shop' };

/**
 * @param {{ chromium: any, issuer: string, port: number, check: (ok: unknown, message: string) => void,
 *   mint: (scope: string, subject: string, options: { client: string, audience: string }) => string }} smoke
 */
export async function smokeSwarm({ chromium, issuer, port, check, mint }) {
  const origin = `http://127.0.0.1:${port}`;
  const audience = `${origin}/mcp`;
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
      DATA_ENCRYPTION_KEYS: JSON.stringify({ smoke: randomBytes(32).toString('base64') }),
      OBSERVABILITY_ENABLED: 'true',
      CONSOLE_ENABLED: 'true',
      CONSOLE_OAUTH_CLIENT_ID: CLIENT,
      SWARM_ENABLED: 'true',
      SWARM_GITHUB_ENABLED: 'true',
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
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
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
    const signIn = async () => {
      await page.goto(`${origin}/console`);
      const paste = page.getByLabel('Access token', { exact: true });
      // With browser sign-in configured, pasting a token is the folded-away second way in.
      await page.locator('details.sign-in-fallback > summary').click();
      const token = mint('mcp:manage observability:read swarm:read swarm:manage', 'smoke-person', {
        client: CLIENT,
        audience,
      });
      await paste.fill(token);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByRole('heading', { name: 'Overview', level: 1 }).waitFor();
    };

    await signIn();
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByRole('navigation', { name: 'Console' }).getByRole('link', { name: 'Swarm' }).click();
    await page.getByText('No runs yet.').waitFor();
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
    check(await focused('GitHub'), 'the link of the agent opens at the place that connects GitHub');
    await shoot('swarm-github');
    await pressed('Connect GitHub');
    await page.getByText('GitHub was not connected.', { exact: false }).waitFor();
    // GitHub adds the installation to the address when the App is installed on the way.
    answer = 'code=smoke-code&installation_id=99&setup_action=install';
    await pressed('Connect GitHub');
    await page.getByText('Connected as smoke-person', { exact: false }).waitFor();
    check(
      returned.length === 2 && page.url() === `${origin}/console/swarm/github`,
      'after connecting, the address holds nothing GitHub sent',
    );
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
    check(page.url() === `${origin}/console/swarm/github`, 'an interrupted connection returns to the GitHub page');
    await shoot('swarm-github-interrupted');
    await page.reload();
    await page.getByText('Connected as smoke-person', { exact: false }).waitFor();
    check((await unfinished.count()) === 0, 'an interrupted connection is mentioned once');
    await page.goto(`${origin}/console/swarm`);
    await page.getByText('No runs yet.').waitFor();

    // An agent asks; the person sees exactly what a yes allows and gives it by keyboard.
    await api('/runs', CODING);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByRole('heading', { name: CODING.goal }).waitFor();
    const terms = await page.locator('.swarm-card').first().textContent();
    check(
      ['acme/shop', '#42', '$1.00', 'hour', 'Standard'].every((text) => terms?.includes(text)),
      'the approval shows the repository, issue, maximum cost, time limit and privacy',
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
        (await page.getByRole('button', { name: 'Stop everything' }).isVisible()),
      'an approval no agent used yet stays in sight and can be stopped',
    );
    await shoot('swarm-approved');
    const controls = '**/console/api/v1/swarm/controls';
    await page.route(controls, (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }),
    );
    await page.reload();
    await page.getByText('could not check whether Swarm is stopped', { exact: false }).waitFor();
    check(
      await page.getByRole('button', { name: 'Stop everything' }).isVisible(),
      'stopping stays on offer, with the failure shown, when its state cannot be read',
    );
    await shoot('swarm-controls-unread', ['light']);
    await page.unroute(controls);
    const { runId } = (await api('/runs', CODING)).run;

    const refused = { ...RESEARCH, idempotencyKey: 'declined', goal: 'Read the whole internet' };
    await api('/runs', refused);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByRole('button', { name: 'Decline' }).click();
    await page.getByText('Declined. Nothing was started.').waitFor();
    check((await api('/runs', refused)).error === 'approval_denied', 'a declined request starts nothing');

    // A second request, and a run with a question by now: both wait for the person.
    await api('/runs', RESEARCH);
    // The gateway trusts what it knows of a run for two seconds.
    await page.waitForTimeout(2_500);
    await page.reload();
    await page.getByRole('heading', { name: RESEARCH.goal }).waitFor();
    await page.getByRole('heading', { name: 'Needs you' }).waitFor();
    const groups = await page.locator('main .panel h2').allTextContents();
    check(
      groups.join() === 'Waiting for your approval,Needs you,GitHub',
      `runs that need the person come first (${groups.join(', ')})`,
    );
    await shoot('swarm-list');
    await page.getByRole('button', { name: 'Approve' }).click();
    await page.getByText('Approved. Tell your agent', { exact: false }).waitFor();

    // The run page follows events, answers and raises the cap without leaving it.
    await page.getByRole('link', { name: CODING.goal }).click();
    await page.getByText('Open a draft pull request with this fix').first().waitFor();
    for (const output of await page.getByText('Output', { exact: true }).all()) await output.click();
    check(
      (await page.evaluate(() => window.__injected === undefined && !document.querySelector('main img, main b'))) &&
        (await page.locator('.swarm-output').first().textContent())?.includes('<b>not markup</b>'),
      'what an agent wrote is shown as text, never as markup',
    );
    const diff = page.locator('.swarm-diff').first();
    check(
      await diff.evaluate(
        (box) => box.scrollWidth > box.clientWidth && box.getBoundingClientRect().right <= innerWidth,
      ),
      'a long diff line scrolls inside its box on a phone',
    );
    await shoot('swarm-run-question');
    await pressed('Approve');
    await page.getByLabel('New cap in dollars').first().waitFor();
    await page.getByText('The next step could cost more', { exact: false }).waitFor();
    await shoot('swarm-run-budget');
    await pressed('Raise the cap to $2.00');
    await page.getByText('The cap is now $2.00.').waitFor();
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
    // This gateway stores no files, so the run names files that have no artifact.
    const { files } = await api(`/runs/${runId}/result`);
    check(
      files.length === 2 &&
        files.every(({ artifactId, state }) => artifactId === null && state === 'refused') &&
        (await page.getByText('Not saved', { exact: true }).count()) === 2 &&
        (await page.getByText('This gateway has no file storage set up.').count()) === 2,
      'the result says which files were not saved, and why',
    );
    await shoot('swarm-run-result');
    // The cost can settle after the end; the budget follows it.
    const resultOf = '**/console/api/v1/swarm/runs/*/result';
    const ended = await api(`/runs/${runId}/result`);
    const settled = { ...ended, spend: { ...ended.spend, actualMicros: 1_230_000 } };
    await page.route(resultOf, (route) => route.fulfill({ json: settled }));
    await page.reload();
    await page.locator('.swarm-amounts').getByText('$1.23', { exact: true }).waitFor();
    check(true, 'the budget of a finished run shows the cost that settled after its end');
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
    await pressed('Stop this run');
    check(await focused('Keep it running'), 'a confirmation puts the focus on the way out');
    await shoot('swarm-run-confirm', ['light']);
    await page.keyboard.press('Escape');
    check(await focused('Stop this run'), 'Escape closes the confirmation and returns the focus');
    await page.goto(`${origin}/console/swarm`);
    await pressed('Stop everything');
    await page.getByRole('button', { name: 'Stop everything', exact: true }).click();
    await page.getByText('Swarm is stopped: no new run can start.', { exact: true }).waitFor();
    check(await page.getByText('Stopping 1 run.', { exact: true }).isVisible(), 'a stop says that runs are stopping');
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
      (await page.getByRole('button', { name: 'Stop everything' }).isVisible()) &&
        !(await page.getByText('Swarm is stopped: no new run can start.').isVisible()),
      'an outdated stopped state never hides the stop button',
    );
    await shoot('swarm-stopped-unread', ['light']);
    await page.unroute(controls);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByRole('button', { name: 'Allow new runs again' }).click();
    await page.getByText('New runs can start again.', { exact: false }).waitFor();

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
    await page.getByRole('heading', { name: 'Sign in to the console' }).waitFor();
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
