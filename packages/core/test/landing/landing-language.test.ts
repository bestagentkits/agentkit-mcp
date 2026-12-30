import { describe, expect, it } from 'vitest';
import * as englishContent from '../../src/landing/landing-content.js';
import * as vietnameseContent from '../../src/landing/landing-content-vi.js';
import { renderLandingPage } from '../../src/landing/landing-page.js';
import { createTestApp, ISSUER, RESOURCE } from '../helpers.js';

const headers = { accept: 'text/html', 'accept-language': 'vi-VN,vi', cookie: 'lang=vi' };
const root = 'https://gw.test/';

describe('landing page language', () => {
  it('isolates language by URL, with neither cookies nor client code', async () => {
    const { fetchApp } = await createTestApp();
    const [en, vi, again] = await Promise.all([
      fetchApp(root, { headers }),
      fetchApp(`${root}?lang=vi`, { headers: { accept: 'text/html', 'accept-language': 'en-US' } }),
      fetchApp(root, { headers }),
    ]);
    for (const response of [en, vi, again]) {
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(response.headers.get('vary')).toBe('Accept');
      expect(response.headers.get('cache-control')).toMatch(/^private/);
      expect(response.headers.get('content-security-policy')).toBe(en.headers.get('content-security-policy'));
    }
    expect(en.headers.get('content-language')).toBe('en');
    expect(vi.headers.get('content-language')).toBe('vi');
    const english = await en.text();
    expect(await again.text()).toBe(english);
    const vietnamese = await vi.text();
    for (const [html, lang, other] of [
      [english, 'en', 'vi'],
      [vietnamese, 'vi', 'en'],
    ] as const) {
      expect(html).toContain(`<html lang="${lang}">`);
      expect(html).toContain('<link rel="alternate" hreflang="vi" href="/?lang=vi">');
      expect(html).toContain('<link rel="alternate" hreflang="en" href="/">');
      expect(html).toContain(`<a class="brand" href="${lang === 'vi' ? '/?lang=vi' : '/'}"`);
      const switches = html.match(/<div class="languages"[^>]*>(.*?)<\/div>/s)?.[1] ?? '';
      expect(switches).toContain('href="/" lang="en" hreflang="en" aria-label="English"');
      expect(switches).toContain('href="/?lang=vi" lang="vi" hreflang="vi" aria-label="Tiếng Việt"');
      expect(switches).toContain(`aria-current="page">${lang.toUpperCase()}</a>`);
      expect(switches).not.toContain(`aria-current="page">${other.toUpperCase()}</a>`);
      const desktop = html.match(/<div class="desktop-links">(.*?)<\/div>/s)?.[1];
      const mobile = html.match(/<div class="menu-panel" id="menu-panel">(.*?)<\/div>/s)?.[1];
      expect(desktop).toContain('href="#how"');
      // The phone menu also lists the console, which a wide header offers as a button instead.
      expect(mobile?.replace(/\s*<a href="\/console">[^<]*<\/a>/, '')).toBe(desktop);
      expect(html).toContain('id="menu-button" href="#menu"');
      expect(html).toContain('id="menu" href="#menu-button"');
      expect(html).not.toMatch(/<script|\son(?:click|load)=|\sstyle=/i);
    }
    expect(vietnamese.match(/<style>.*?<\/style>/s)?.[0]).toBe(english.match(/<style>.*?<\/style>/s)?.[0]);
    expect(vietnamese).toContain('<title>AgentKit MCP – Một MCP cho tất cả</title>');
    expect(vietnamese).toContain('<meta property="og:locale" content="vi_VN">');
    expect(vietnamese).toContain('Giữa hàng triệu máy chủ MCP,');
    expect(vietnamese).toContain('Chuyển đến nội dung chính');
    expect(vietnamese).toContain('Trạng thái</a>');
    expect(vietnamese).toContain('aria-label="Danh mục"');
    expect(vietnamese.match(/<a href="#how">Cách hoạt động<\/a>/g)).toHaveLength(2);
    expect(vietnamese).not.toMatch(/There are millions|How it works|Skip to content|The full feature list/);
    expect(english).not.toMatch(/Giữa hàng triệu|Cách hoạt động|Chuyển đến nội dung chính/);
  });

  it('uses English for unrecognized and ambiguous choices without reflecting them', async () => {
    const { fetchApp } = await createTestApp();
    const english = await (await fetchApp(root, { headers })).text();
    for (const query of [
      'lang=',
      'lang=en',
      'lang=vi-VN',
      'lang=vi&lang=en',
      'lang=en&lang=vi',
      'lang=vi%22%3E%3Cscript%3E',
    ]) {
      const response = await fetchApp(`${root}?${query}`, { headers });
      expect(response.headers.get('content-language')).toBe('en');
      expect(await response.text()).toBe(english);
    }
  });

  it('keeps the JSON description independent of the language', async () => {
    const { fetchApp } = await createTestApp();
    const original = await (await fetchApp(root)).json();
    for (const accept of ['application/json', '*/*', 'text/html;q=0,application/json']) {
      const response = await fetchApp(`${root}?lang=vi`, { headers: { ...headers, accept } });
      expect(response.headers.get('content-type')).toMatch(/^application\/json/);
      expect(response.headers.get('content-language')).toBeNull();
      expect(await response.json()).toEqual(original);
    }
  });

  it('covers the same features, examples, roadmap issues and questions in each language', () => {
    const structure = (content: typeof englishContent) => ({
      shortcuts: content.PRIMARY_FEATURES.map(({ id, icon, title }) => ({ id, icon, title })),
      groups: [...content.PRIMARY_FEATURES, ...content.OTHER_FEATURES].map(({ id, items, note }) => ({
        id,
        entries: items.length,
        note: note && [note.preview, note.path],
      })),
      issues: content.INCOMING_FEATURES.map(({ issues }) => issues),
      examples: content.USE_CASES.map(({ icon, snippet }) => ({
        icon,
        commands: snippet.match(/\b[a-z]+(?:_[a-z]+)+\b/g),
      })),
      questions: content.FAQ.length,
    });
    expect(structure(vietnameseContent)).toEqual(structure(englishContent));
  });

  it.each(['en', 'vi'] as const)(
    'offers a copyable command and the full endpoint in the closing invitation (%s)',
    (lang) => {
      const mcp = 'https://gw.test:8443/teams/shared/mcp';
      const html = renderLandingPage({ mcp, issuer: ISSUER, consoleEnabled: true }, lang);
      const command = html.match(/<pre class="cmd-line"[^>]*>(.*?)<\/pre>/s)?.[1];
      expect(command).toBe(`<code>claude mcp add --transport http agentkit ${mcp}</code>`);
      const closing = html.split('<section class="dawn"')[1]?.split('</section>')[0];
      expect(closing).toContain(`<code>${mcp}</code>`);
    },
  );

  it.each([true, false])(
    'retains section order, commands and access to the configured instance (console %s)',
    (consoleEnabled) => {
      const urls = { mcp: RESOURCE, issuer: ISSUER, consoleEnabled };
      const en = renderLandingPage(urls);
      const vi = renderLandingPage(urls, 'vi');
      const ids = (html: string) => [...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id);
      const commands = (html: string) => html.match(/<pre\b.*?<\/pre>/gs);
      expect(ids(vi)).toEqual(ids(en));
      expect(commands(vi)).toEqual(commands(en));
      expect(vi).toContain(RESOURCE);
      expect(vi).toContain(`href="${ISSUER}"`);
      expect(vi.includes('href="/console"')).toBe(consoleEnabled);
      expect(vi.includes('href="/console">Bảng điều khiển</a>')).toBe(consoleEnabled);
      const preview = vi.split('id="agents"')[1]?.split('</dd>')[0] ?? '';
      expect(preview).toContain('nhà cung cấp mô hình của riêng mình');
      for (const text of ['#choose-a-model-provider', 'swarm_preview', 'swarm_start', 'swarm_status', 'swarm_result'])
        expect(preview).toContain(text);
      expect(vi.split('<section id="incoming"')[1]?.split('</section>')[0]).not.toContain('AgentKit Swarm');
    },
  );
});
