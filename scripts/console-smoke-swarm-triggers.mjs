// The "Work from GitHub" part of the Swarm console smoke test: a person who has no rule yet makes one by
// keyboard alone, sees what it would do before turning it on, watches a signed delivery start work, and
// pauses and ends the rule.
import { createHmac } from 'node:crypto';

/**
 * @param {{ page: any, context: any, origin: string, secret: string,
 *   check: (ok: unknown, message: string) => void, shoot: (name: string) => Promise<void>,
 *   signIn: (subject: string) => Promise<void> }} smoke
 */
export async function smokeSwarmTriggers({ page, context, origin, secret, check, shoot, signIn }) {
  /** Tab from the top until the control with this label or text has focus. */
  const tabTo = async (name) => {
    await page.evaluate(() => document.activeElement?.blur());
    for (let i = 0; i < 90; i++) {
      await page.keyboard.press('Tab');
      const found = await page.evaluate(() => {
        const element = document.activeElement;
        const text =
          element?.getAttribute('aria-label') ?? element?.labels?.[0]?.textContent ?? element?.textContent ?? '';
        return text.trim();
      });
      if (found.startsWith(name)) return;
    }
    throw new Error(`The keyboard does not reach ${name}`);
  };
  const press = async (name, key = 'Enter') => {
    await tabTo(name);
    await page.keyboard.press(key);
  };

  await context.clearCookies();
  await signIn('smoke-rules');
  await page.goto(`${origin}/console/swarm`);
  await page.getByRole('link', { name: 'GitHub App', exact: true }).click();
  await page.getByRole('link', { name: 'Manage rules for GitHub issues' }).click();
  await page.getByText('No rule yet.').waitFor();
  await page.getByText('Connect your GitHub account first.', { exact: false }).waitFor();
  check(true, 'without GitHub the page says to connect it first');
  await shoot('triggers-connect');

  await page.route('https://github.com/**', (route) => {
    const state = new URL(route.request().url()).searchParams.get('state');
    const location = `${origin}/console/swarm/github?code=smoke-code&state=${state}`;
    return route.fulfill({ status: 302, headers: { location } });
  });
  await page.getByRole('link', { name: 'Connect GitHub' }).click();
  await page.getByRole('button', { name: 'Connect GitHub' }).click();
  await page.getByText('Connected as smoke-person', { exact: false }).waitFor();
  await page.unroute('https://github.com/**');

  await page.goto(`${origin}/console/swarm/triggers`);
  const form = page.getByRole('region', { name: 'New rule' });
  await form.getByLabel('Repository').waitFor();
  check(
    (await form.getByLabel('Most for one run, in dollars').inputValue()) === '2.00' &&
      (await form.getByLabel('Most in one day, in dollars').inputValue()) === '6.00' &&
      (await form.getByLabel('Most in one month, in dollars').inputValue()) === '' &&
      (await form.getByLabel('The rule ends after').inputValue()) === '30',
    'a new rule comes with limits and an end date that work as they are',
  );
  check(
    await form.getByRole('button', { name: 'Check what it would do' }).isDisabled(),
    'nothing is sent without a repository',
  );
  await shoot('triggers-empty');
  const posts = [];
  const count = (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/console/api/v1/swarm/triggers') {
      posts.push(request.postDataJSON().activate);
    }
  };
  page.on('request', count);
  await tabTo('Repository');
  await page.keyboard.type('https://github.com/acme/shop');
  await tabTo('Most in one month');
  await page.keyboard.type('1');
  check(
    await form.getByRole('button', { name: 'Check what it would do' }).isDisabled(),
    'a monthly limit must cover at least one run',
  );
  await page.keyboard.press('Backspace');
  await page.keyboard.type('4');
  await press('Check what it would do');
  await page.getByRole('heading', { name: 'What would happen' }).waitFor();
  const quote = await page.locator('.swarm-rule-quote').textContent();
  check(
    [
      'up to $2.00',
      'up to $6.00, at most 2 runs',
      'up to $4.00, $0.00 already reserved',
      'DeepSeek',
      'Issues: Read and write',
    ].every((text) => quote.includes(text)),
    `the dry run shows the limits, the model and that no comment will appear (${quote})`,
  );
  check((await page.getByText('No rule yet.').count()) === 1, 'the dry run stores nothing');
  await shoot('triggers-quote');
  await press('Turn on');
  const rules = page.getByRole('region', { name: 'Your rules' });
  await rules.getByRole('heading', { name: 'acme/shop' }).waitFor();
  check((await rules.getByText('On', { exact: true }).count()) === 1, 'the rule is on after “Turn on”');
  page.off('request', count);
  check(posts.length === 2 && posts[0] === false && posts[1] === true, 'one dry run and one activation only');
  check((await rules.getByText('$4.00 a month', { exact: false }).count()) === 1, 'the rule kept its monthly limit');
  const said = 'The rule for acme/shop is on. It is listed under “Your rules”.';
  // The focus moves in an effect, after the next paint.
  check(
    await page
      .waitForFunction(
        (text) =>
          document.activeElement?.getAttribute('role') === 'status' && document.activeElement.textContent === text,
        said,
        { timeout: 3000 },
      )
      .then(
        () => true,
        () => false,
      ),
    'turning a rule on is said, with the focus on it',
  );

  const body = JSON.stringify({
    action: 'labeled',
    repository: { id: 7 },
    installation: { id: 5 },
    sender: { id: 101, login: 'smoke-person', type: 'User' },
    issue: { number: 42, state: 'open', updated_at: new Date().toISOString() },
    label: { name: 'ai-handle' },
  });
  const delivered = await fetch(`${origin}/webhooks/github/swarm`, {
    method: 'POST',
    headers: {
      'x-github-event': 'issues',
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    },
    body,
  });
  const answer = await delivered.json();
  check(answer.outcome === 'started', `a signed label starts work (${JSON.stringify(answer)})`);
  await page.reload();
  await rules.getByText('Issue #42, label added: work started.').waitFor();
  check(
    await rules.getByRole('link', { name: 'See the run of issue 42' }).isVisible(),
    'what happened is said in words, with a way to the run',
  );
  await shoot('triggers-on');

  await press('Pause the rule for acme/shop');
  await page.getByText('Paused. Nothing new starts', { exact: false }).waitFor();
  await rules.getByText('Paused', { exact: true }).waitFor();
  await press('Resume the rule for acme/shop');
  await page.getByText('On again.', { exact: false }).waitFor();
  await press('End this rule');
  // The focus moves in an effect, after the next paint.
  check(
    await page
      .waitForFunction(() => document.activeElement?.textContent === 'Keep the rule', null, { timeout: 3000 })
      .then(
        () => true,
        () => false,
      ),
    'ending a rule asks once, with the focus on the way out',
  );
  await shoot('triggers-end');
  await page.getByRole('button', { name: 'End this rule', exact: true }).click();
  await page.getByText('Ended. Nothing new starts', { exact: false }).waitFor();
  await page.getByText('Ended rules (1)').waitFor();
  check((await page.getByText('No rule yet.').count()) === 1, 'an ended rule is folded away');
}
