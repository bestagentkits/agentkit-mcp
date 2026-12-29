import { filmSection, LANDING_FILM } from './landing-film.js';
import { BRAND_MARK, BRAND_SPRITE } from './landing-illustrations.js';
import {
  connectSection,
  consoleSection,
  ctaSection,
  escapeHtml,
  faqSection,
  featuresSection,
  flowSection,
  heroSection,
  incomingSection,
  type PageValues,
  REPOSITORY,
  useCasesSection,
} from './landing-sections.js';
import type { ConsoleShots } from './landing-shots.js';
import { LANDING_CSS } from './landing-styles.js';

/**
 * The public landing page at `/`, shown to browsers only: a request that does not ask for HTML
 * still gets the JSON service description. The page is static apart from the instance's own URLs,
 * carries no script, and inlines its one stylesheet, which the policy pins by SHA-256 digest.
 */

export { escapeHtml };

export interface LandingPageUrls {
  /** The MCP endpoint, e.g. https://mcp.agentkit.best/mcp. */
  mcp: string;
  /** The OAuth authorization server's issuer, e.g. https://agentkit.best. */
  issuer: string;
  /** Whether this instance serves the web console under `/console`. */
  consoleEnabled: boolean;
  /** The screenshots its console bundle carries; without them the page shows none. */
  consoleShots?: ConsoleShots;
}

let styleDigest: Promise<string> | undefined;

/** Base64 SHA-256 of the inline stylesheet, computed once per isolate. */
function landingStyleDigest(): Promise<string> {
  styleDigest ??= crypto.subtle
    .digest('SHA-256', new TextEncoder().encode(LANDING_CSS))
    .then((buffer) => {
      let binary = '';
      for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
      return btoa(binary);
    })
    .catch((error: unknown) => {
      // Do not keep a failure for the life of the isolate; the next request tries again.
      styleDigest = undefined;
      throw error;
    });
  return styleDigest;
}

/** The page's policy: its pinned style and nothing else; links may leave, nothing may load. */
export async function landingContentSecurityPolicy(): Promise<string> {
  return [
    "default-src 'none'",
    `style-src 'sha256-${await landingStyleDigest()}'`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    `media-src ${LANDING_FILM.origin}`,
    // 'self' is the console screenshots; the film's poster comes from the CDN.
    `img-src 'self' ${LANDING_FILM.origin}`,
  ].join('; ');
}

const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).host : url);

/** The landing page document for this instance. */
export function renderLandingPage(urls: LandingPageUrls, lang: 'en' | 'vi' = 'en'): string {
  const v: PageValues = {
    mcp: escapeHtml(urls.mcp),
    mcpHost: escapeHtml(hostOf(urls.mcp)),
    issuer: escapeHtml(urls.issuer),
    issuerHost: escapeHtml(hostOf(urls.issuer)),
    consoleEnabled: urls.consoleEnabled,
    consoleShots: urls.consoleShots ?? {},
    claudeCode: escapeHtml(`claude mcp add --transport http agentkit ${urls.mcp}`),
    jsonConfig: escapeHtml(JSON.stringify({ mcpServers: { agentkit: { type: 'http', url: urls.mcp } } }, null, 2)),
  };
  const vi = lang === 'vi';
  const home = vi ? '/?lang=vi' : '/';
  const brand = `<a class="brand" href="${home}" aria-label="${vi ? 'Trang chủ AgentKit MCP' : 'AgentKit MCP home'}">${BRAND_MARK}<span class="brand-word">AgentKit</span><span class="brand-chip">MCP</span></a>`;
  const consoleLink = v.consoleEnabled ? `<a href="/console">${vi ? 'Bảng điều khiển' : 'Console'}</a>` : '';
  const consoleTop = v.consoleEnabled ? '<a class="btn btn-ghost btn-sm nav-console" href="/console">Console</a>' : '';
  const sections = `<a href="#how">${vi ? 'Cách hoạt động' : 'How it works'}</a>
<a href="#use-cases">${vi ? 'Ứng dụng' : 'Use cases'}</a>
<a href="#connect">${vi ? 'Bắt đầu' : 'Get started'}</a>
<a href="#features">${vi ? 'Tính năng' : 'Features'}</a>
<a href="#faq">${vi ? 'Hỏi đáp' : 'FAQ'}</a>`;
  const github = `<a href="${REPOSITORY}">GitHub</a>`;
  const menu = vi ? 'Danh mục' : 'Menu';
  const closeMenu = vi ? 'Đóng danh mục' : 'Close menu';

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${vi ? 'AgentKit MCP – Một MCP cho tất cả' : 'AgentKit MCP: one MCP for all, and this one is yours'}</title>
<meta name="description" content="${vi ? 'Kết nối kỹ năng, máy chủ MCP và API qua một cổng MCP mã nguồn mở. Khám phá cách AgentKit Swarm làm việc trên đám mây trong bản thử nghiệm trên staging.' : 'Connect your skills, MCP servers and APIs through one open-source gateway. Explore the staging preview of background agents with AgentKit Swarm.'}">
<link rel="alternate" hreflang="en" href="/">
<link rel="alternate" hreflang="vi" href="/?lang=vi">
<meta property="og:type" content="website">
<meta property="og:locale" content="${vi ? 'vi_VN' : 'en_US'}">
<meta property="og:locale:alternate" content="${vi ? 'en_US' : 'vi_VN'}">
<meta property="og:title" content="${vi ? 'Giữa hàng triệu máy chủ MCP, đây là MCP của bạn' : 'There are millions of MCP servers, but this one is yours'}">
<meta property="og:description" content="${vi ? 'Một kết nối cho kỹ năng, máy chủ MCP và API. Xem AgentKit Swarm làm việc trên đám mây trong bản thử nghiệm trên staging.' : 'One connection for skills, MCP servers and APIs. See how cloud agents work in the AgentKit Swarm staging preview.'}">
<meta name="color-scheme" content="dark light">
<style>${LANDING_CSS}</style>
</head>
<body>
${BRAND_SPRITE}
<a class="skip" href="#main">${vi ? 'Chuyển đến nội dung chính' : 'Skip to content'}</a>
<header class="top"><div class="wrap top-row">
${brand}
<nav class="links" aria-label="${vi ? 'Điều hướng chính' : 'Primary'}">
<div class="desktop-links">${sections}
${github}</div>
<div class="languages" role="group" aria-label="${vi ? 'Ngôn ngữ' : 'Language'}">
<a href="/" lang="en" hreflang="en" aria-label="English"${vi ? '' : ' aria-current="page"'}>EN</a>
<a href="/?lang=vi" lang="vi" hreflang="vi" aria-label="Tiếng Việt"${vi ? ' aria-current="page"' : ''}>VI</a>
</div>
<div class="menu">
<a class="menu-toggle" id="menu" href="#menu-button" aria-label="${closeMenu}" aria-controls="menu-panel" aria-expanded="true"><span>${vi ? 'Đóng' : 'Close'}</span><svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20"><path d="m5 5 10 10M15 5 5 15"/></svg></a>
<a class="menu-toggle" id="menu-button" href="#menu" aria-label="${menu}" aria-controls="menu-panel" aria-expanded="false"><span>${menu}</span><svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20"><path d="M3 5h14M3 10h14M3 15h14"/></svg></a>
<div class="menu-panel" id="menu-panel">${[sections, consoleLink, github].filter(Boolean).join('\n')}</div></div>
${consoleTop}
<a class="btn btn-primary btn-sm" href="#connect">${vi ? 'Kết nối' : 'Connect'}</a>
</nav>
</div></header>
<main id="main">
${heroSection(v, lang)}
${filmSection(lang)}
${flowSection(v, lang)}
${useCasesSection(lang)}
${connectSection(v, lang)}
${consoleSection(v, lang)}
${featuresSection(lang)}
${incomingSection(lang)}
${faqSection(lang)}
${ctaSection(v, lang)}
</main>
<footer class="foot"><div class="wrap foot-row">
${brand}
<p class="fine">${vi ? 'Một MCP cho tất cả. Cổng MCP mã nguồn mở theo giấy phép Apache-2.0.' : 'One MCP for all. Open-source gateway under Apache-2.0.'}</p>
<nav aria-label="${vi ? 'Chân trang' : 'Footer'}">
<a href="${REPOSITORY}">GitHub</a>
<a href="${v.issuer}">AgentKit</a>
${consoleLink}
<a href="/healthz">${vi ? 'Trạng thái' : 'Status'}</a>
</nav>
</div></footer>
</body>
</html>
`;
}

/** True when an Accept header lists text/html, as every browser navigation does. */
export function prefersHtml(accept: string | undefined): boolean {
  if (!accept) return false;
  return accept.split(',').some((part) => {
    const [type, ...params] = part.trim().toLowerCase().split(';');
    return type?.trim() === 'text/html' && !params.some((p) => /^\s*q\s*=\s*0(\.0*)?\s*$/.test(p));
  });
}
