import { describe, expect, it } from 'vitest';
import { filmSection, LANDING_FILM } from '../../src/landing/landing-film.js';
import { renderLandingPage } from '../../src/landing/landing-page.js';

describe('AgentKit MCP homepage film', () => {
  it.each(['en', 'vi'] as const)('offers just the %s showreel and its matching poster', (lang) => {
    const html = renderLandingPage(
      { mcp: 'https://gateway.test/mcp', issuer: 'https://id.test', consoleEnabled: false },
      lang,
    );
    const film = filmSection(lang);
    const asset = `${LANDING_FILM.origin}/videos/site-assets-v1/agentkit-mcp/agentkit-mcp-showreel-v1-${lang}`;
    expect(html).toContain(film);
    expect(html.match(/<video\b/g)).toHaveLength(1);
    expect(film.match(/<source\b/g)).toHaveLength(2);
    expect(film).toContain(`poster="${asset}-poster.jpg"`);
    // The first playable source wins, so the smaller AV1 file has to come before H.264.
    const av1 = film.indexOf(
      `<source src="${asset}-av1.mp4" type="video/mp4; codecs=&quot;av01.0.08M.08, mp4a.40.2&quot;">`,
    );
    expect(av1).toBeGreaterThan(-1);
    expect(film.indexOf(`<source src="${asset}.mp4" type="video/mp4">`)).toBeGreaterThan(av1);
    expect(film).toContain(`<a href="${asset}.mp4">`);
    expect(film).toContain('controls preload="none" playsinline');
    expect(film).not.toMatch(/autoplay|<script|<iframe/i);
    expect(film).not.toContain('staging');
    expect(film).toContain(lang === 'vi' ? 'phụ đề tiếng Việt' : 'English narration and captions');
    expect(film).toContain(lang === 'vi' ? 'đang trong giai đoạn thử nghiệm' : 'in preview');
  });
});
