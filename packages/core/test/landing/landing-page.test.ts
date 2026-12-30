import { describe, expect, it } from 'vitest';
import { LANDING_FILM } from '../../src/landing/landing-film.js';
import { prefersHtml, renderLandingPage } from '../../src/landing/landing-page.js';
import { createTestApp, RESOURCE } from '../helpers.js';

const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

const URLS = { mcp: RESOURCE, issuer: 'https://issuer.test', consoleEnabled: true };
const SHOTS = Object.fromEntries(
  ['home', 'session', 'servers', 'phone'].flatMap((id) =>
    ['light', 'dark'].map((theme) => [`${id}-${theme}`, `shot-${id}-${theme}-0a1b2c3d.webp`]),
  ),
);

describe('console on the landing page', () => {
  it.each(['en', 'vi'] as const)('offers the console in the header and shows its screenshots (%s)', (lang) => {
    const html = renderLandingPage({ ...URLS, consoleShots: SHOTS }, lang);
    const header = html.split('<header class="top">')[1]?.split('</header>')[0] ?? '';
    expect(header).toContain('<a class="btn btn-ghost btn-sm nav-console" href="/console">Console</a>');
    const section = html.split('<section id="console"')[1]?.split('</section>')[0] ?? '';
    for (const name of Object.values(SHOTS)) expect(section).toContain(`/console/assets/${name}`);
    // Every screenshot says what it shows and waits until it is near before it loads.
    const images = section.match(/<img [^>]+>/g) ?? [];
    expect(images).toHaveLength(4);
    for (const image of images) expect(image).toMatch(/alt="[^"]+".*loading="lazy"/);
  });

  it('shows no screenshot and no console button where the console is off', () => {
    const html = renderLandingPage({ ...URLS, consoleEnabled: false, consoleShots: SHOTS });
    expect(html).not.toContain('/console/assets/');
    expect(html).not.toContain('nav-console"');
  });

  it('leaves out a screenshot that lacks one of its themes', () => {
    const { 'home-light': _, ...partial } = SHOTS;
    const html = renderLandingPage({ ...URLS, consoleShots: partial });
    expect(html).not.toContain('shot-home-');
    expect(html).toContain('shot-session-dark-');
  });
});

describe('landing logo', () => {
  it('draws the mark in a window that starts where the symbol is placed, so none of it is cut off', () => {
    const html = renderLandingPage(URLS);
    const symbol = html.match(/<symbol id="ak-icon" viewBox="\d+ \d+ (\d+ \d+)">/);
    expect(symbol).not.toBeNull();
    const marks = [...html.matchAll(/<svg class="brand-mark" viewBox="([^"]+)"/g)].map((mark) => mark[1]);
    expect(marks.length).toBeGreaterThan(0);
    for (const window of marks) expect(window).toBe(`0 0 ${symbol?.[1]}`);
  });
});

describe('root landing page', () => {
  it('serves HTML to a browser with a CSP that pins its only style', async () => {
    const { fetchApp } = await createTestApp();
    const res = await fetchApp('https://gw.test/', { headers: { accept: BROWSER_ACCEPT } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(res.headers.get('vary')).toMatch(/Accept/);
    expect(res.headers.get('cache-control')).toMatch(/^private/);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).toMatch(/style-src 'sha256-[A-Za-z0-9+/]+=*'/);
    expect(csp).not.toMatch(/script-src|unsafe-inline/);
    // The product film and its poster are the only remote resources, both from the AgentKit CDN;
    // 'self' is for the console screenshots this instance serves.
    expect(csp).toContain(`media-src ${LANDING_FILM.origin}`);
    expect(csp).toContain(`img-src 'self' ${LANDING_FILM.origin}`);
    const html = await res.text();
    expect(html).toContain(`poster="${LANDING_FILM.poster}"`);
    expect(html).toContain(`<source src="${LANDING_FILM.src}" type="video/mp4">`);
    expect(html).toMatch(/<video[^>]*\bpreload="none"/);
    expect(html).not.toMatch(/<video[^>]*\bautoplay/);
    for (const url of html.match(/\b(?:src|poster)="https:[^"]+"/g) ?? []) {
      expect(url).toContain(`"${LANDING_FILM.origin}/`);
    }
    expect(html).not.toMatch(/<script/i);
    expect(html.match(/<style>/g)).toHaveLength(1);
    expect(html).toContain(RESOURCE);
    expect(html).toContain('incoming');
    expect(html).toContain('There are millions of MCP servers,</span> <span class="h1-b">but this one is yours.');

    const style = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>'));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(style)));
    const b64 = btoa(String.fromCharCode(...digest));
    expect(csp).toContain(`'sha256-${b64}'`);
  });

  it('links to the main features in order and distinguishes the previews from the roadmap', async () => {
    const { fetchApp } = await createTestApp();
    const html = await (await fetchApp('https://gw.test/', { headers: { accept: BROWSER_ACCEPT } })).text();
    const hero = html.split('<section class="hero"')[1]?.split('</section>')[0] ?? '';
    const features = html.split('<dl class="values">')[1]?.split('</dl>')[0] ?? '';
    const ordered = [
      ['skills', 'Skills over MCP'],
      ['mcps', 'MCPs over MCP'],
      ['apis', 'APIs over MCP'],
      ['databases', 'Databases over MCP'],
      ['ssh', 'SSH over MCP'],
      ['agents', 'Agents over MCP'],
    ];
    expect(
      Array.from(hero.matchAll(/<a href="#(\w+)"><svg.*?<span>([^<]+)<\/span>/g), ([, id, title]) => [id, title]),
    ).toEqual(ordered);
    const groups = Array.from(
      features.matchAll(/<div class="value"(?: id="(\w+)" tabindex="-1")?>\s*<dt><span[^>]*>\d+<\/span>([^<]+)<\/dt>/g),
      ([, id, title]) => [id, title],
    );
    expect(groups.slice(0, ordered.length)).toEqual(ordered);
    expect(groups[ordered.length]?.[1]).toBe('One MCP for all');
    const databases = features.split('id="databases"')[1]?.split('</dd>')[0] ?? '';
    for (const text of ['PostgreSQL', 'order_status', 'approve its fingerprint', '/blob/main/docs/databases.md']) {
      expect(databases).toContain(text);
    }
    expect(databases).not.toContain('Staging preview');
    const ssh = features.split('id="ssh"')[1]?.split('</dd>')[0] ?? '';
    for (const text of ['/blob/main/apps/ssh-runner/README.md', 'no generic shell', 'wait for your approval']) {
      expect(ssh).toContain(text);
    }
    expect(ssh).not.toContain('Staging preview');
    expect(new Set(groups.map(([, title]) => title)).size).toBe(groups.length);
    expect(hero).toContain('AgentKit Swarm preview');
    const preview = features.split('id="agents"')[1]?.split('</dd>')[0] ?? '';
    for (const text of [
      '<strong>Preview</strong>',
      'your own model provider',
      '/blob/main/docs/swarm.md#choose-a-model-provider',
      'swarm_preview',
      'swarm_start',
      'swarm_status',
      'swarm_result',
      'draft pull request',
      'charges nothing',
    ]) {
      expect(preview).toContain(text);
    }
    expect(html).not.toMatch(/staging preview|operators only|on staging\./i);
    expect(html.split('<section id="incoming"')[1]?.split('</section>')[0]).not.toContain('AgentKit Swarm');
  });

  it('keeps the JSON service description for MCP clients and scripts', async () => {
    const { fetchApp } = await createTestApp();
    for (const accept of [undefined, 'application/json', '*/*', 'application/json, text/event-stream']) {
      const res = await fetchApp('https://gw.test/', accept ? { headers: { accept } } : {});
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await res.json()).toMatchObject({ name: 'AgentKit MCP', mcp: RESOURCE, health: '/healthz' });
    }
  });

  it('reads Accept the way browsers send it', () => {
    expect(prefersHtml(BROWSER_ACCEPT)).toBe(true);
    expect(prefersHtml('TEXT/HTML')).toBe(true);
    expect(prefersHtml('text/html;q=0')).toBe(false);
    expect(prefersHtml('text/html; q=0.0, application/json')).toBe(false);
    expect(prefersHtml('application/json')).toBe(false);
    expect(prefersHtml(undefined)).toBe(false);
  });
});
