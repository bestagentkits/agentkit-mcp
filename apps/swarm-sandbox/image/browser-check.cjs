#!/usr/local/bin/node
// In the optional browser image only. Run as the ordinary workspace user, inside the sandbox.
const { chromium } = require('/opt/playwright-core');

async function check() {
  const [port, selector, expected] = process.argv.slice(2);
  if (!/^\d{4,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535 || !selector || !expected) {
    throw new Error('Invalid assertion');
  }
  const origin = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-headless-shell', timeout: 10_000 });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    // Local preview only. A redirect or subresource must not turn this into a remote browser.
    await context.routeWebSocket('**/*', (socket) => socket.close());
    await context.route('**/*', async (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin || request.method() !== 'GET') return route.abort();
      const response = await route.fetch({ maxRedirects: 0, timeout: 5_000 }).catch(() => null);
      if (!response || (response.status() >= 300 && response.status() < 400)) return route.abort();
      return route.fulfill({ response });
    });
    const page = await context.newPage();
    const res = await page.goto(origin, { timeout: 10_000 });
    if (!res?.ok()) throw new Error('Local preview unavailable');
    const element = page.locator(selector);
    if (!(await element.isVisible())) return false;
    // biome-ignore lint/performance/useDomNodeTextContent: Assert the rendered label, excluding hidden text.
    return (await element.innerText({ timeout: 2_000 })).trim() === expected;
  } finally {
    await browser.close();
  }
}

// Emit only a stable assertion name and result. No raw DOM, response, selector, stack or screenshot.
check().then(
  (pass) => {
    console.log('TAP version 13');
    console.log(`${pass ? 'ok' : 'not ok'} 1 - preview text`);
    console.log('1..1');
    console.log('# tests 1');
    console.log(`# pass ${Number(pass)}`);
    console.log(`# fail ${Number(!pass)}`);
    process.exitCode = pass ? 0 : 1;
  },
  () => {
    console.error('NOT_VERIFIED: Check the browser image, local preview and assertion arguments.');
    process.exitCode = 2;
  },
);
