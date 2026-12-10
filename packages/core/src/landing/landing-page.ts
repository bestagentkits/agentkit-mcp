import { INCOMING_FEATURES, SHIPPED_FEATURE_GROUPS } from './landing-content.js';
import { LANDING_CSS } from './landing-styles.js';

/**
 * The public landing page at `/`, shown to browsers only: a request that does not ask for HTML
 * still gets the JSON service description. The page is static apart from the instance's own URLs,
 * carries no script, and inlines its one stylesheet, which the policy pins by SHA-256 digest.
 */

const REPOSITORY = 'https://github.com/bestagentkits/agentkit-mcp';

export interface LandingPageUrls {
  /** The MCP endpoint, e.g. https://mcp.agentkit.best/mcp. */
  mcp: string;
  /** The OAuth authorization server's issuer, e.g. https://agentkit.best. */
  issuer: string;
  /** Whether this instance serves the web console under `/console`. */
  consoleEnabled: boolean;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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
  ].join('; ');
}

function renderShipped(): string {
  return SHIPPED_FEATURE_GROUPS.map(
    (group) => `<article class="card">
<h3>${escapeHtml(group.title)}</h3>
<ul>${group.items
      .map((item) => `<li><strong>${escapeHtml(item.name)}</strong>${escapeHtml(item.description)}</li>`)
      .join('')}</ul>
</article>`,
  ).join('\n');
}

function renderIncoming(): string {
  return INCOMING_FEATURES.map(
    (item) =>
      `<li><strong>${escapeHtml(item.name)} <span class="tag tag-incoming">incoming</span>${item.issues
        .map(
          (issue) => ` <a class="issue" href="${REPOSITORY}/issues/${issue}" aria-label="Issue ${issue}">#${issue}</a>`,
        )
        .join('')}</strong>${escapeHtml(item.description)}</li>`,
  ).join('');
}

/** The landing page document for this instance. */
export function renderLandingPage(urls: LandingPageUrls): string {
  const mcp = escapeHtml(urls.mcp);
  const issuer = escapeHtml(urls.issuer);
  const issuerHost = escapeHtml(URL.canParse(urls.issuer) ? new URL(urls.issuer).host : urls.issuer);
  const consoleLink = urls.consoleEnabled ? '<a class="btn btn-ghost" href="/console">Open the console</a>' : '';
  const consoleNav = urls.consoleEnabled ? '<a href="/console">Console</a>' : '';
  const claudeCode = escapeHtml(`claude mcp add --transport http agentkit ${urls.mcp}`);
  const jsonConfig = escapeHtml(JSON.stringify({ mcpServers: { agentkit: { type: 'http', url: urls.mcp } } }, null, 2));

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentKit MCP: one MCP endpoint for your agents</title>
<meta name="description" content="AgentKit MCP is an open-source MCP gateway: one OAuth-protected endpoint that federates upstream MCP servers, skills, artifacts and approvals for Claude and other MCP clients.">
<meta name="color-scheme" content="light dark">
<style>${LANDING_CSS}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top"><div class="wrap">
<a class="brand" href="/" aria-label="AgentKit MCP home"><span class="brand-mark" aria-hidden="true"></span><span class="brand-name">Agent<em>Kit</em> MCP</span></a>
<nav class="links" aria-label="Primary">
<a class="opt" href="#features">Features</a>
<a class="opt" href="#incoming">Incoming</a>
<a class="opt" href="${REPOSITORY}">GitHub</a>
${consoleNav}
<a class="btn btn-primary" href="#connect">Connect</a>
</nav>
</div></header>
<main id="main">
<div class="wrap">
<div class="hero">
<span class="overline">Open source · Apache-2.0</span>
<h1>One MCP endpoint for every tool your agents use.</h1>
<p class="lede">AgentKit MCP is a gateway that sits between your MCP client and the servers, skills and files it needs. Sign in once with your AgentKit account, and Claude or any other MCP client reaches all of it through a single OAuth-protected endpoint, with policy, approvals and an audit trail in between.</p>
<div class="actions">
<a class="btn btn-primary" href="#connect">Connect a client</a>
${consoleLink}
<a class="btn btn-ghost" href="${REPOSITORY}">View source</a>
</div>
<p class="endpoint">MCP endpoint <code>${mcp}</code> · Sign-in through <a href="${issuer}">${issuerHost}</a></p>
</div>
</div>

<section id="features" aria-labelledby="features-title"><div class="wrap">
<h2 id="features-title">What it does today</h2>
<p class="section-lede">Everything below ships in the gateway now. Some features are optional modules an operator turns on; the <code>server_info</code> tool lists what this instance runs, and the <a href="${REPOSITORY}">repository</a> documents each one in depth.</p>
<div class="grid three">
${renderShipped()}
</div>
</div></section>

<section id="incoming" aria-labelledby="incoming-title"><div class="wrap">
<h2 id="incoming-title">Incoming</h2>
<p class="section-lede">Planned work tracked in open issues. These are not available yet; follow the linked issue for status.</p>
<div class="card"><ul>${renderIncoming()}</ul></div>
</div></section>

<section id="connect" aria-labelledby="connect-title"><div class="wrap">
<h2 id="connect-title">Connect your client</h2>
<p class="section-lede">Any MCP client that speaks Streamable HTTP and OAuth can connect. The first request opens a sign-in at ${issuerHost}; approve access and the client keeps the token.</p>
<ol class="steps">
<li><h3>Claude Code</h3><p>Add the server from your terminal, then run <code>/mcp</code> in Claude Code and choose to authenticate.</p><pre><code>${claudeCode}</code></pre></li>
<li><h3>Claude Desktop and claude.ai</h3><p>Add a custom connector (remote MCP server) and paste the endpoint:</p><pre><code>${mcp}</code></pre></li>
<li><h3>Other MCP clients</h3><p>Point the client at the endpoint over HTTP. Most clients accept a configuration like this:</p><pre><code>${jsonConfig}</code></pre></li>
<li><h3>Sign in and check</h3><p>Your client opens the AgentKit sign-in page at <a href="${issuer}">${issuerHost}</a>. After you approve, call the <code>server_info</code> tool to see the protocol versions, enabled modules and the scopes you granted.</p></li>
</ol>
</div></section>
</main>
<footer><div class="wrap">
<span>AgentKit MCP · Apache-2.0</span>
<nav aria-label="Footer">
<a href="${REPOSITORY}">GitHub</a>
<a href="${issuer}">AgentKit</a>
${consoleNav}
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
