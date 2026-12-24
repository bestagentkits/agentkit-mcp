import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { appCookies, sessionCookie } from '../src/headers.js';
import { PREVIEW_HEADERS } from '../src/runtime.js';
import { appOrigin, CAPABILITY, cookie, DOMAIN, FRAME, own, RUN, SESSION, setup } from './support/fakes.js';

describe('what the app sees', () => {
  it('gets localhost, its own cookies and nothing of ours or of the network', async () => {
    const { handle, runtime } = setup();
    const url = await appOrigin();
    await handle(
      own(`${url}/a/b?c=1`, {
        method: 'POST',
        body: 'data',
        headers: {
          cookie: `${cookie}; __Host-app-theme=dark; planted=1; __Secure-x=2`,
          origin: url,
          referer: `${url}/page`,
          authorization: 'Bearer app-own',
          'cf-connecting-ip': '1.2.3.4',
          'x-forwarded-for': '1.2.3.4',
          forwarded: 'for=1.2.3.4',
          'x-real-ip': '1.2.3.4',
          [PREVIEW_HEADERS.capability]: 'forged',
          'swarm-preview-anything': 'forged',
        },
      }),
    );
    const [sent = new Request('http://nothing')] = runtime.forwarded;
    expect(sent.url).toBe('http://localhost:5173/a/b?c=1');
    expect(await sent.text()).toBe('data');
    const headers = Object.fromEntries(sent.headers);
    expect(headers).toMatchObject({
      host: 'localhost:5173',
      origin: 'http://localhost:5173',
      referer: 'http://localhost:5173/page',
      cookie: 'theme=dark',
      authorization: 'Bearer app-own',
      [PREVIEW_HEADERS.capability]: CAPABILITY,
      [PREVIEW_HEADERS.runId]: RUN,
    });
    expect(JSON.stringify(headers)).not.toMatch(/1\.2\.3\.4|forged|planted/);
    expect(JSON.stringify(headers)).not.toContain(SESSION);
  });
});

describe('cookies that another preview set for the whole domain', () => {
  it.each(['\u2000', '\u00a0'])('are not ours when the name starts with %j', (space) => {
    expect(appCookies(`a=1; ${space}__Host-app-evil=2; __Host-app-own=3`)).toBe('own=3');
    expect(sessionCookie(`${space}__Host-preview-session=${'x'.repeat(43)}; ${cookie}`)).toBe(SESSION);
    expect(sessionCookie(`${space}__Host-preview-session=${SESSION}`)).toBeNull();
    expect(appCookies(`a=1;\t __Host-app-own=3 \t`)).toBe('own=3');
  });

  it('cannot lock a visitor out', async () => {
    const { handle } = setup();
    const planted = `\u00a0__Host-preview-session=${'x'.repeat(43)}`;
    const response = await handle(own(`${await appOrigin()}/`, { headers: { cookie: `${planted}; ${cookie}` } }));
    expect(response.status).toBe(200);
  });
});

describe('what the browser gets', () => {
  it('passes only listed headers, holds cookies to this address and adds the policy', async () => {
    const { handle, runtime } = setup();
    runtime.app = () => {
      const headers = new Headers({
        'content-type': 'text/html',
        etag: '"1"',
        'x-powered-by': 'dev',
        'x-request-id': 'r1',
        'x-frame-options': 'DENY',
        'x-accel-redirect': '/x',
        'x-anything': '1',
        'x-dns-prefetch-control': 'on',
        link: '<https://evil.example>; rel=preconnect',
        refresh: '0;url=https://evil.example',
        'report-to': '{}',
        nel: '{}',
        'reporting-endpoints': 'a="https://evil.example"',
        'content-security-policy': 'default-src *',
        'access-control-allow-origin': '*',
        'service-worker-allowed': '/',
        'clear-site-data': '"cookies"',
        'cache-control': 'public, max-age=9999',
        'referrer-policy': 'unsafe-url',
      });
      headers.append('set-cookie', 'id=1; Domain=devpocket.app; Path=/x; HttpOnly; SameSite=Lax');
      headers.append('set-cookie', '__Host-preview-session=stolen');
      headers.append('set-cookie', 'nameless');
      return new Response('ok', { headers });
    };
    const url = await appOrigin();
    const response = await handle(own(`${url}/`));
    expect(response.headers.getSetCookie()).toEqual([
      '__Host-app-id=1; HttpOnly; SameSite=Lax; Path=/; Secure',
      '__Host-app-__Host-preview-session=stolen; Path=/; Secure',
    ]);
    const headers = Object.fromEntries(response.headers);
    for (const name of [
      'link',
      'refresh',
      'report-to',
      'nel',
      'reporting-endpoints',
      'access-control-allow-origin',
      'service-worker-allowed',
      'clear-site-data',
      'x-frame-options',
      'x-accel-redirect',
      'x-anything',
    ]) {
      expect(headers[name], name).toBeUndefined();
    }
    expect(headers).toMatchObject({
      etag: '"1"',
      'x-powered-by': 'dev',
      'x-request-id': 'r1',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-dns-prefetch-control': 'off',
    });
    const policy = headers['content-security-policy'] ?? '';
    expect(policy).toContain("default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:;");
    expect(policy).toContain(`frame-ancestors ${FRAME}`);
    expect(policy).toContain("form-action 'self'");
    expect(policy).not.toContain('*');
  });

  it.each([
    'https://evil.example/',
    '//evil.example/x',
    '/\\evil.example',
    'http://localhost:9999/',
    'https://open.devpocket.app/',
    'http://user@localhost:5173/',
    'javascript:alert(1)',
    'data:text/html,x',
  ])('refuses a redirect to %s', async (location) => {
    const { handle, runtime } = setup();
    runtime.app = () => new Response(null, { status: 302, headers: { location } });
    const response = await handle(own(`${await appOrigin()}/`));
    expect([response.status, response.headers.get('location')]).toEqual([502, null]);
  });

  it('rewrites a redirect to itself', async () => {
    const { handle, runtime } = setup();
    const url = await appOrigin();
    const redirects: [string, string][] = [
      ['/login?a=1', '/login?a=1'],
      ['next', '/dir/next'],
      ['http://localhost:5173/x', '/x'],
      ['http://0.0.0.0:5173/y', '/y'],
      [`${url}/z`, '/z'],
    ];
    for (const [location, to] of redirects) {
      runtime.app = () => new Response(null, { status: 302, headers: { location } });
      const response = await handle(own(`${url}/dir/page`));
      expect(response.headers.get('location'), location).toBe(url + to);
    }
  });

  it('answers 502 once when the app cannot be reached', async () => {
    const { handle, runtime } = setup();
    runtime.app = () => Promise.reject(new Error('down'));
    const response = await handle(own(`${await appOrigin()}/`, { method: 'POST', body: 'x' }));
    expect([response.status, runtime.forwarded.length]).toEqual([502, 1]);
  });
});

describe('our own error answers on an app address', () => {
  it('may be shown in our frame, and nowhere else', async () => {
    const { handle, runtime } = setup();
    const url = await appOrigin();
    const policy = async (request: Request) => (await handle(request)).headers.get('content-security-policy');
    const inFrame = `frame-ancestors ${FRAME};`;
    expect(await policy(own(`${url}/`, { headers: { cookie: '' } }))).toContain(inFrame);
    runtime.app = () => Promise.reject(new Error('down'));
    expect(await policy(own(`${url}/`))).toContain(inFrame);
    runtime.app = () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
    expect(await policy(own(`${url}/`))).toContain(inFrame);
    runtime.budget = 0;
    const upload = { method: 'POST', body: 'x', headers: { 'content-length': '1' } };
    expect(await policy(own(`${url}/`, upload))).toContain(inFrame);
    for (const other of [`https://${DOMAIN}/x`, `${FRAME}/x`, `https://api.${DOMAIN}/`]) {
      expect(await policy(own(other)), other).toContain("frame-ancestors 'none'");
    }
  });

  it('answers an unexpected failure with our headers', async () => {
    const { handle, runtime } = setup();
    runtime.app = () => ({ status: 200, headers: null }) as unknown as Response;
    const response = await handle(own(`${await appOrigin()}/`));
    expect(response.status).toBe(502);
    expect(response.headers.get('content-security-policy')).toContain(`frame-ancestors ${FRAME};`);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('the configuration', () => {
  const source = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const config = JSON.parse(source) as { compatibility_flags: string[]; observability: unknown };

  it('tells the Worker when a visitor goes away', () => {
    expect(config.compatibility_flags).toContain('enable_request_signal');
  });

  it('records no request addresses, which hold paths of the app', () => {
    expect(config.observability).toMatchObject({ logs: { invocation_logs: false }, traces: { enabled: false } });
  });
});
