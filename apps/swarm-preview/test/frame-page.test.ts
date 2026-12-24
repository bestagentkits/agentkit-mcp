import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT } from '../src/frame-page.js';
import { appOrigin, DOMAIN, FRAME, GRANT, setup } from './support/fakes.js';

/** Just enough of a browser to run the page's script and record what it does, in order. */
function run(
  hash: string,
  options: { language?: string; jar?: string; answers?: (path: string) => Promise<unknown> } = {},
) {
  const events: string[] = [];
  const texts: Record<string, string> = {};
  const attributes: Record<string, string> = {};
  const cookies: string[] = [];
  let frame: { src?: string; title?: string; removed: boolean } | null = null;
  const element = (id: string) => ({
    set textContent(value: string) {
      texts[id] = value;
    },
    parentNode: { appendChild: () => events.push('frame added') },
  });
  const document = {
    documentElement: {} as { lang?: string },
    title: '',
    visibilityState: 'visible',
    get cookie() {
      return options.jar ?? 'planted=1; other=2';
    },
    set cookie(value: string) {
      cookies.push(value);
    },
    getElementById: element,
    head: { appendChild: (meta: { content: string }) => events.push(`policy ${meta.content}`) },
    createElement(tag: string) {
      if (tag !== 'iframe') return {};
      frame = { removed: false };
      return Object.assign(frame, {
        setAttribute: (name: string, value: string) => {
          attributes[name] = value;
        },
        remove() {
          if (frame) frame.removed = true;
        },
      });
    },
    addEventListener: () => {},
  };
  const answers =
    options.answers ??
    (async (path: string) =>
      path === '/.preview/session' ? { status: 204 } : { status: 200, json: async () => ({ open: true }) });
  const fetch = (url: string) => {
    events.push(`fetch ${url}`);
    return answers(new URL(url).pathname);
  };
  const location = { hash, hostname: `open.${DOMAIN}`, pathname: '/' };
  const history = { replaceState: (_: unknown, __: string, url: string) => events.push(`history ${url}`) };
  new Function('document', 'location', 'history', 'navigator', 'fetch', 'addEventListener', SCRIPT)(
    document,
    location,
    history,
    { language: options.language ?? 'en-US' },
    fetch,
    () => {},
  );
  return { events, texts, attributes, cookies, document, frame: () => frame };
}

const label = async () => new URL(await appOrigin()).hostname.split('.')[0] ?? '';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the frame page', () => {
  it.each([
    ['', 'nothing'],
    ['#app=api&grant=GRANT', 'a name in use'],
    ['#app=LABEL.devpocket.app&grant=GRANT', 'a host name'],
    ['#app=evil.example/x&grant=GRANT', 'an address'],
    ['#app=LABEL%20https://evil.example&grant=GRANT', 'a second source'],
    ['#app=LABEL%3B%20frame-src%20*&grant=GRANT', 'a second directive'],
    ['#app=LABEL&grant=short', 'no usable grant'],
  ])('creates no frame and asks nobody for %s (%s)', async (hash) => {
    const page = run(hash.replace('LABEL', await label()).replace('GRANT', GRANT));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.events).toEqual([expect.stringMatching(/^history \/(#app=[0-9a-f]{32}-[a-z2-7]{30})?$/)]);
    expect(page.frame()).toBeNull();
    expect(page.texts.status).toContain('closed');
  });

  it('clears the address, narrows the policy and only then loads the app in a sandbox', async () => {
    const name = await label();
    const app = `https://${name}.${DOMAIN}`;
    const page = run(`#app=${name}&grant=${GRANT}`);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.events).toEqual([
      `history /#app=${name}`,
      `policy frame-src ${app}; connect-src ${app}`,
      `fetch ${app}/.preview/session`,
      'frame added',
    ]);
    expect(page.attributes).toEqual({
      sandbox: 'allow-scripts allow-same-origin allow-forms allow-modals',
      referrerpolicy: 'origin',
    });
    expect(page.frame()?.src).toBe(`${app}/.preview/enter`);
    expect(page.cookies).toContain(`planted=; Max-Age=0; Path=/; Secure; Domain=${DOMAIN}`);
    expect(page.cookies).toHaveLength(4);
  });

  it('keeps the app in the address, never the grant, and loads it again while the session holds', async () => {
    const name = await label();
    const app = `https://${name}.${DOMAIN}`;
    const page = run(`#app=${name}`);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.events).toEqual([
      `history /#app=${name}`,
      `policy frame-src ${app}; connect-src ${app}`,
      `fetch ${app}/.preview/status`,
      'frame added',
    ]);
    expect(page.frame()?.src).toBe(`${app}/.preview/enter`);
  });

  it('creates no frame on a reload once the preview is closed', async () => {
    const closed = async () => ({ status: 200, json: async () => ({ open: false }) });
    const page = run(`#app=${await label()}`, { answers: closed });
    await vi.advanceTimersByTimeAsync(0);
    expect([page.frame(), page.texts.status]).toEqual([null, expect.stringContaining('closed')]);
  });

  it('removes a planted cookie under its exact name, Unicode spaces included', async () => {
    const page = run(`#app=${await label()}&grant=${GRANT}`, { jar: 'a=1; \u2000__Host-app-evil=1' });
    expect(page.cookies).toContain('\u2000__Host-app-evil=; Max-Age=0; Path=/; Secure');
    expect(page.cookies).toContain('a=; Max-Age=0; Path=/; Secure');
  });

  it.each([
    ['says it is closed', async () => ({ status: 200, json: async () => ({ open: false }) })],
    ['refuses', async () => ({ status: 404 })],
    ['does not answer', () => Promise.reject(new Error('timeout'))],
  ])('removes the frame when the app %s', async (_, status) => {
    const page = run(`#app=${await label()}&grant=${GRANT}`, {
      answers: (path) => (path === '/.preview/session' ? Promise.resolve({ status: 204 }) : status()),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.frame()?.removed).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(page.frame()?.removed).toBe(true);
  });

  it('creates no frame when the grant is refused', async () => {
    const page = run(`#app=${await label()}&grant=${GRANT}`, { answers: async () => ({ status: 404 }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.frame()).toBeNull();
  });

  it('speaks Vietnamese to a Vietnamese browser', async () => {
    const page = run(`#app=${await label()}&grant=${GRANT}`, { language: 'vi-VN' });
    expect(page.texts.warning).toContain('chưa được kiểm duyệt');
    expect(page.document.documentElement.lang).toBe('vi');
  });

  it('is served with a policy that nobody may embed', async () => {
    const { handle, runtime } = setup();
    const page = await handle(new Request(`${FRAME}/`));
    const policy = page.headers.get('content-security-policy') ?? '';
    expect(page.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain(`frame-src https://*.${DOMAIN};`);
    expect(policy).toContain("script-src 'self';");
    expect(await page.text()).toContain('Unreviewed preview');
    expect((await handle(new Request(`${FRAME}/frame.js`))).status).toBe(200);
    expect((await handle(new Request(`${FRAME}/`, { method: 'POST' }))).status).toBe(404);
    expect((await handle(new Request(`${FRAME}/constructor`))).status).toBe(404);
    expect(runtime.checks).toEqual([]);
  });
});
