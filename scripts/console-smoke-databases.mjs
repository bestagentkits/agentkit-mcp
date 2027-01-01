import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function consoleDatabaseFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ak-console-test-'));
  const path = join(root, createHash('sha256').update('smoke-person').digest('hex'));
  mkdirSync(path);
  const db = new DatabaseSync(join(path, 'reports.sqlite'));
  try {
    db.exec(
      "CREATE TABLE orders (tenant_id TEXT, ref TEXT, status TEXT, internal TEXT); INSERT INTO orders VALUES ('north','A123','delivered','internal-only'),('south','A123','pending','internal-only')",
    );
  } finally {
    db.close();
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// All pages use the built gateway and a real read-only snapshot. No hosted services or user credentials.
export async function smokeDatabases({ page, chooseTheme, check, mint }) {
  const nav = page.getByRole('navigation', { name: 'Console' });
  const activate = async (locator) => {
    await locator.focus();
    await page.keyboard.press('Enter');
  };
  const button = (name) => page.getByRole('button', { name, exact: true });
  const advanced = page.getByRole('navigation', { name: 'Advanced database views' });
  const view = (name) => advanced.getByRole('link', { name, exact: true });
  async function widths(view) {
    for (const theme of ['Light', 'Dark']) {
      await chooseTheme(theme);
      for (const width of [390, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 850 });
        check(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          `${view} fits ${width} px in ${theme}`,
        );
        if (process.env.CONSOLE_SMOKE_SHOTS && (width === 390 || width === 1440)) {
          await page.screenshot({
            path: `${process.env.CONSOLE_SMOKE_SHOTS}/db-${view}-${theme}-${width}.png`,
            fullPage: true,
          });
        }
      }
    }
  }
  await page.setViewportSize({ width: 1280, height: 850 });
  await activate(nav.getByRole('link', { name: 'Databases', exact: true }));
  await page.getByText('Connect your first database', { exact: true }).waitFor();
  await activate(page.getByRole('link', { name: 'Connect a database' }));
  const connector = page.getByRole('combobox', { name: /^Connector/ });
  await connector.selectOption('SQLite');
  await page.getByLabel('Connection name', { exact: true }).fill('order_reports');
  await page.getByLabel('Snapshot filename', { exact: true }).fill('reports.sqlite');
  await widths('connect');
  await activate(button('Test connection'));
  check(await button('Save and turn on').isEnabled(), 'The preset is ready to save without any choice');
  await widths('preset');
  await page.getByRole('checkbox', { name: 'orders', exact: true }).press('Enter');
  check(await button('Save and turn on').isVisible(), 'Enter on a checkbox does not save');
  await page.getByText('More options', { exact: true }).click();
  await page.getByRole('combobox', { name: /^Rows agents can read/ }).selectOption('tenant_id');
  await page.getByLabel('Tenant value', { exact: true }).fill('north');
  await activate(button('Saved lookup'));
  await page.getByLabel('Query name', { exact: true }).fill('order_status');
  await activate(button('Fields of orders'));
  await page.getByLabel('Return orders.status').check();
  await page.getByLabel('Filter orders.ref').check();
  await widths('scope');
  await activate(button('Save and turn on'));
  await button('Review order_status').waitFor();
  await page.waitForLoadState('networkidle');
  check(!(await advanced.count()), 'Schema, permissions and activity wait under Advanced');
  await widths('tools');
  await activate(page.getByRole('link', { name: 'Try order_status', exact: true }));
  await page.getByText(/Use AgentKit to run order_status on my order_reports database/).waitFor();
  check(await button('Copy prompt').isVisible(), 'Try gives a request to paste into the AI app');
  await widths('try');
  await page.getByText('Or run it here with an access token', { exact: true }).click();
  await widths('run');
  await chooseTheme('System');
  await page.getByLabel('ref', { exact: true }).fill('A123');
  const credential = page.getByLabel('MCP access token', { exact: true });
  await credential.fill(mint('mcp:discover mcp:invoke', 'smoke-person', { client: 'smoke-database-agent' }));
  await activate(button('Run query'));
  await page.getByRole('table', { name: 'Query results' }).getByText('delivered', { exact: true }).waitFor();
  check((await credential.inputValue()) === '', 'Query clears the invocation credential');
  check(
    await page.evaluate(
      () => !document.body.innerText.includes('pending') && !document.body.innerText.includes('internal-only'),
    ),
    'Query returns only the approved field and tenant',
  );
  await page.getByText('Advanced: schema, permissions and activity', { exact: true }).click();
  for (const section of ['Schema', 'Permissions', 'Activity & traces']) {
    await activate(view(section));
    await page.waitForLoadState('networkidle');
    check((await view(section).getAttribute('aria-current')) === 'page', `Advanced database view ${section}`);
    await widths(section.split(' ')[0].toLowerCase());
  }
  await chooseTheme('System');
  // The whole run shares one account's observability allowance per minute; wait it out if spent.
  const views = page.locator('#db-advanced');
  await views
    .getByText(/order_status|Too many requests/)
    .first()
    .waitFor();
  if (await views.getByText('Too many requests', { exact: true }).count()) {
    await page.waitForTimeout(61_000);
    await activate(views.getByRole('button', { name: 'Refresh' }).first());
  }
  await views
    .getByText(/order_status/)
    .first()
    .waitFor();
  check(
    await page.evaluate(() => !document.body.innerText.includes('internal-only')),
    'No preview rows without an invocation',
  );
}
