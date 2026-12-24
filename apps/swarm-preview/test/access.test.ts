import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appOrigin, cookie, FRAME, GRANT, own, SESSION, setup } from './support/fakes.js';

const fromFrame = (url: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  new Request(url, {
    ...init,
    headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'empty', origin: FRAME, ...init.headers },
  });

const enter = (url: string, headers: Record<string, string> = {}) =>
  new Request(`${url}/.preview/enter`, {
    headers: {
      'sec-fetch-site': 'same-site',
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
      referer: `${FRAME}/`,
      cookie,
      ...headers,
    },
  });

describe('the grant', () => {
  it('is taken only from our frame page', async () => {
    const { handle, runtime } = setup();
    const url = `${await appOrigin()}/.preview/session`;
    const wrong: Record<string, string>[] = [
      { origin: await appOrigin(2) },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-origin' },
      { 'sec-fetch-dest': 'document' },
    ];
    for (const headers of wrong) {
      const response = await handle(fromFrame(url, { method: 'POST', body: GRANT, headers }));
      expect(response.status, JSON.stringify(headers)).toBe(404);
    }
    expect((await handle(fromFrame(url))).status).toBe(404);
    for (const body of ['short', 'g'.repeat(10_000), `${'g'.repeat(42)};`]) {
      expect((await handle(fromFrame(url, { method: 'POST', body }))).status).toBe(404);
    }
    expect(runtime.exchanges).toEqual([]);
  });

  it('becomes a host-only session cookie, once', async () => {
    const { handle } = setup();
    const url = `${await appOrigin()}/.preview/session`;
    const first = await handle(fromFrame(url, { method: 'POST', body: GRANT }));
    expect(first.status).toBe(204);
    expect(first.headers.get('set-cookie')).toBe(
      `__Host-preview-session=${SESSION}; Path=/; Secure; HttpOnly; SameSite=Strict`,
    );
    expect(first.headers.get('access-control-allow-origin')).toBe(FRAME);
    const second = await handle(fromFrame(url, { method: 'POST', body: GRANT }));
    expect([second.status, second.headers.get('set-cookie')]).toEqual([404, null]);
  });
});

describe('who may ask the app', () => {
  it.each([
    ['no Sec-Fetch-Site', { 'sec-fetch-site': '' }],
    ['another site', { 'sec-fetch-site': 'cross-site' }],
    ['another preview', { 'sec-fetch-site': 'same-site' }],
    ['a typed address', { 'sec-fetch-site': 'none', 'sec-fetch-dest': 'document' }],
    ['a tab of its own', { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }],
    ['a plugin', { 'sec-fetch-dest': 'object' }],
    ['no destination', { 'sec-fetch-dest': '' }],
    ['a service worker script', { 'sec-fetch-dest': 'serviceworker' }],
    ['a service worker header', { 'service-worker': 'script' }],
    ['no cookie', { cookie: '' }],
    ['a made up cookie', { cookie: `__Host-preview-session=${'x'.repeat(43)}` }],
    ['two session cookies', { cookie: `${cookie}; ${cookie}` }],
  ])('refuses %s', async (_, headers) => {
    const { handle, runtime } = setup();
    const request = own(`${await appOrigin()}/`, { headers: headers as Record<string, string> });
    for (const [name, value] of Object.entries(headers)) if (!value) request.headers.delete(name);
    expect((await handle(request)).status).toBe(404);
    expect(runtime.forwarded).toEqual([]);
  });

  it('lets the frame page load the app, and no other preview send its frame there', async () => {
    const { handle } = setup();
    const url = await appOrigin();
    const entered = await handle(enter(url));
    expect(entered.status).toBe(200);
    expect(await entered.text()).toContain('url=/');
    expect(entered.headers.get('content-security-policy')).toContain(`frame-ancestors ${FRAME}`);
    const sibling = `${await appOrigin(2)}/`;
    const wrong: Record<string, string>[] = [
      { referer: sibling },
      { referer: '' },
      { 'sec-fetch-dest': 'document' },
      { cookie: '' },
    ];
    for (const headers of wrong) {
      expect((await handle(enter(url, headers))).status).toBe(404);
    }
  });

  it('never forwards a reserved path', async () => {
    const { handle, runtime } = setup();
    const url = await appOrigin();
    for (const path of ['/.preview', '/.preview/other', '/.preview/status', '/a/../.preview/session']) {
      await handle(own(url + path));
    }
    expect(runtime.forwarded).toEqual([]);
  });

  it('tells the frame page whether the preview is still open', async () => {
    const { handle, runtime, clock } = setup();
    const url = `${await appOrigin()}/.preview/status`;
    const ask = async () => (await handle(fromFrame(url, { headers: { cookie } }))).json();
    expect(await ask()).toEqual({ open: true });
    runtime.open = false;
    clock.now += 5_000;
    expect(await ask()).toEqual({ open: false });
  });
});

describe('the check of every request', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('uses a yes for less than 5 seconds and never remembers a no', async () => {
    const { handle, runtime, clock } = setup();
    const url = `${await appOrigin()}/`;
    expect((await handle(own(url))).status).toBe(200);
    runtime.open = false;
    clock.now += 4_999;
    expect((await handle(own(url))).status).toBe(200);
    clock.now += 1;
    expect((await handle(own(url))).status).toBe(404);
    runtime.open = true;
    expect((await handle(own(url))).status).toBe(200);
  });

  it('does not share a yes between two previews', async () => {
    const { handle, runtime } = setup();
    await handle(own(`${await appOrigin(1)}/`));
    await handle(own(`${await appOrigin(2)}/`));
    expect(new Set(runtime.checks.map((check) => check.label)).size).toBe(2);
  });

  it('takes no answer, an error and a bad answer as no', async () => {
    const { handle, runtime } = setup();
    const url = `${await appOrigin()}/`;
    runtime.silent = true;
    const waiting = handle(own(url));
    await vi.waitFor(() => expect(runtime.checks).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await waiting).status).toBe(404);
    runtime.silent = false;
    for (const port of [80, 70_000, 1.5]) {
      runtime.port = port;
      expect((await handle(own(url))).status).toBe(404);
    }
    runtime.checkSession = () => Promise.reject(new Error('down'));
    expect((await handle(own(url))).status).toBe(404);
    expect(runtime.forwarded).toEqual([]);
  });
});
