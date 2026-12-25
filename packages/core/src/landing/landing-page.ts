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
    `img-src ${LANDING_FILM.origin}`,
  ].join('; ');
}

const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).host : url);

/** The landing page document for this instance. */
export function renderLandingPage(urls: LandingPageUrls): string {
  const v: PageValues = {
    mcp: escapeHtml(urls.mcp),
    mcpHost: escapeHtml(hostOf(urls.mcp)),
    issuer: escapeHtml(urls.issuer),
    issuerHost: escapeHtml(hostOf(urls.issuer)),
    consoleEnabled: urls.consoleEnabled,
    claudeCode: escapeHtml(`claude mcp add --transport http agentkit ${urls.mcp}`),
    jsonConfig: escapeHtml(JSON.stringify({ mcpServers: { agentkit: { type: 'http', url: urls.mcp } } }, null, 2)),
  };
  const consoleLink = v.consoleEnabled ? '<a href="/console">Console</a>' : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentKit MCP: one MCP for all, and this one is yours</title>
<meta name="description" content="There are millions of MCP servers, but this one is yours. AgentKit MCP is an open-source gateway: one endpoint for your MCP servers, APIs, skills and rules.">
<meta property="og:type" content="website">
<meta property="og:title" content="There are millions of MCP servers, but this one is yours">
<meta property="og:description" content="AgentKit MCP: one MCP for all. Your servers, APIs, skills and rules behind a single endpoint.">
<meta name="color-scheme" content="dark light">
<style>${LANDING_CSS}</style>
</head>
<body>
${BRAND_SPRITE}
<a class="skip" href="#main">Skip to content</a>
<header class="top"><div class="wrap top-row">
<a class="brand" href="/" aria-label="AgentKit MCP home">${BRAND_MARK}<span class="brand-word">AgentKit</span><span class="brand-chip">MCP</span></a>
<nav class="links" aria-label="Primary">
<a class="opt" href="#how">How it works</a>
<a class="opt" href="#use-cases">Use cases</a>
<a class="opt" href="#connect">Get started</a>
<a class="opt" href="#features">Features</a>
<a class="opt" href="#faq">FAQ</a>
${v.consoleEnabled ? '<a class="opt" href="/console">Console</a>' : ''}
<a class="opt" href="${REPOSITORY}">GitHub</a>
<details class="menu"><summary>Menu</summary><div class="menu-panel">
<a href="#how">How it works</a><a href="#use-cases">Use cases</a><a href="#connect">Get started</a><a href="#features">Features</a><a href="#faq">FAQ</a>${v.consoleEnabled ? '<a href="/console">Console</a>' : ''}<a href="${REPOSITORY}">GitHub</a>
</div></details>
<a class="btn btn-primary btn-sm" href="#connect">Connect</a>
</nav>
</div></header>
<main id="main">
${heroSection(v)}
${filmSection()}
${flowSection(v)}
${useCasesSection()}
${connectSection(v)}
${consoleSection(v)}
${featuresSection()}
${incomingSection()}
${faqSection()}
${ctaSection(v)}
</main>
<footer class="foot"><div class="wrap foot-row">
<a class="brand" href="/" aria-label="AgentKit MCP home">${BRAND_MARK}<span class="brand-word">AgentKit</span><span class="brand-chip">MCP</span></a>
<p class="fine">One MCP for all. Open-source gateway under Apache-2.0.</p>
<nav aria-label="Footer">
<a href="${REPOSITORY}">GitHub</a>
<a href="${v.issuer}">AgentKit</a>
${consoleLink}
<a href="/healthz">Status</a>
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
