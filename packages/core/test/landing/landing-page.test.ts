import { describe, expect, it } from 'vitest';
import { LANDING_FILM } from '../../src/landing/landing-film.js';
import { prefersHtml } from '../../src/landing/landing-page.js';
import { createTestApp, RESOURCE } from '../helpers.js';

const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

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
    // The product film and its poster are the only remote resources, both from the AgentKit CDN.
    expect(csp).toContain(`media-src ${LANDING_FILM.origin}`);
    expect(csp).toContain(`img-src ${LANDING_FILM.origin}`);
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
