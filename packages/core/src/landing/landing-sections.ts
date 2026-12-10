import { FAQ, INCOMING_FEATURES, SHIPPED_FEATURE_GROUPS, USE_CASES } from './landing-content.js';
import { chatMockup, consoleMockup, flowDiagram, ICONS, setupTerminal } from './landing-illustrations.js';

/**
 * The landing page's sections, each a pure function of already-escaped instance values. Static text
 * comes from landing-content.ts and is escaped here too, so a later edit cannot inject markup.
 */

export const REPOSITORY = 'https://github.com/bestagentkits/agentkit-mcp';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Instance values, every one already HTML-escaped. */
export interface PageValues {
  mcp: string;
  mcpHost: string;
  issuer: string;
  issuerHost: string;
  consoleEnabled: boolean;
  claudeCode: string;
  jsonConfig: string;
}

const consoleButton = (v: PageValues, cls: string): string =>
  v.consoleEnabled ? `<a class="btn ${cls}" href="/console">${ICONS.console}Open the console</a>` : '';

export function heroSection(v: PageValues): string {
  return `<section class="hero" aria-labelledby="hero-title"><div class="wrap hero-grid">
<div>
<span class="overline rise"><span class="pulse" aria-hidden="true"></span>Open-source MCP gateway · Apache-2.0</span>
<h1 id="hero-title" class="rise rise-2">One MCP endpoint for <span class="grad">every tool your agents use.</span></h1>
<p class="lede rise rise-3">AgentKit MCP sits between your MCP client and the servers, skills and files it needs. Sign in once with your AgentKit account; Claude and any other MCP client reach all of it through one OAuth-protected endpoint, with policy, approvals and an audit trail in between.</p>
<div class="actions rise rise-4">
<a class="btn btn-primary" href="#connect">Connect a client${ICONS.arrow}</a>
${consoleButton(v, 'btn-ghost')}
<a class="btn btn-ghost" href="${REPOSITORY}">${ICONS.github}View source</a>
</div>
<p class="endpoint rise rise-4"><span>Endpoint</span><code>${v.mcp}</code><span class="sep" aria-hidden="true"></span><span>Sign-in via <a href="${v.issuer}">${v.issuerHost}</a></span></p>
</div>
<div class="hero-visual rise rise-3">${chatMockup(v.mcpHost)}</div>
</div></section>`;
}

export function flowSection(): string {
  return `<section id="how" aria-labelledby="how-title"><div class="wrap">
<div class="section-head"><span class="eyebrow">How it works</span><h2 id="how-title">Every call passes the same checkpoints.</h2>
<p>Your clients talk to one endpoint. Before anything reaches an upstream server, a skill or a file, the gateway checks who you are, what you granted, what your policy says and whether the tool changed, and writes it all down.</p></div>
<div class="flow">${flowDiagram()}
<div class="legend"><span><b>Sign-in &amp; scopes</b> · AgentKit OAuth, checked on every request</span><span><b>Policy &amp; approvals</b> · allow, deny or hold per tool</span><span><b>Quarantine &amp; audit</b> · changed tools wait; every decision is recorded</span></div>
</div>
</div></section>`;
}

export function useCasesSection(): string {
  const cards = USE_CASES.map(
    (c) => `<article class="case">
<span class="case-icon">${ICONS[c.icon]}</span>
<span class="who">${escapeHtml(c.audience)}</span>
<h3>${escapeHtml(c.title)}</h3>
<p>${escapeHtml(c.description)}</p>
<div class="snippet"><b>›</b> ${escapeHtml(c.snippet)}</div>
</article>`,
  ).join('\n');
  return `<section id="use-cases" aria-labelledby="use-cases-title"><div class="wrap">
<div class="section-head"><span class="eyebrow">Use cases</span><h2 id="use-cases-title">What people use it for.</h2>
<p>Six jobs the gateway does today, each with the tool or setting that does it.</p></div>
<div class="cases">${cards}</div>
</div></section>`;
}

export function consoleSection(v: PageValues): string {
  const items = [
    ['Review changed tool definitions', 'and approve the exact new fingerprint.'],
    ['See every held call', 'with a link to the approval page that decides it.'],
    ['Add and import connections', 'and finish upstream OAuth in the browser.'],
    ['Pin tools and set the exposure mode', 'so agents see what they need.'],
    ['Review audit, traces and health', 'when you need to know what happened.'],
  ]
    .map(
      ([title, rest]) =>
        `<li><span class="check">${ICONS.check}</span><span><b>${escapeHtml(title ?? '')}</b> ${escapeHtml(rest ?? '')}</span></li>`,
    )
    .join('');
  const cta = v.consoleEnabled
    ? `<div class="actions"><a class="btn btn-primary" href="/console">${ICONS.console}Open the console</a></div>`
    : '<p class="muted">This instance does not serve the console.</p>';
  return `<section id="console" aria-labelledby="console-title"><div class="wrap showcase">
<div><span class="eyebrow">Web console</span><h2 id="console-title">Run your gateway from the browser.</h2>
<p class="muted">Sign in with your AgentKit account and manage your connections, tool reviews and diagnostics, without editing a config file.</p>
<ul class="checklist">${items}</ul>${cta}</div>
<div>${consoleMockup(v.mcpHost)}</div>
</div></section>`;
}

export function featuresSection(): string {
  const groups = SHIPPED_FEATURE_GROUPS.map(
    (group, i) => `<article class="feature">
<h3><span class="num">${String(i + 1).padStart(2, '0')}</span>${escapeHtml(group.title)}</h3>
<ul>${group.items
      .map((item) => `<li><strong>${escapeHtml(item.name)}.</strong> ${escapeHtml(item.description)}</li>`)
      .join('')}</ul>
</article>`,
  ).join('\n');
  return `<section id="features" aria-labelledby="features-title"><div class="wrap">
<div class="section-head"><span class="eyebrow">Everything it does today</span><h2 id="features-title">The full feature list.</h2>
<p>All of this ships now. Some features are optional modules an operator turns on; the <code>server_info</code> tool lists what this instance runs, and the <a href="${REPOSITORY}">repository</a> documents each one.</p></div>
<div class="feature-grid">${groups}</div>
</div></section>`;
}

export function connectSection(v: PageValues): string {
  return `<section id="connect" aria-labelledby="connect-title"><div class="wrap steps-grid">
<div><span class="eyebrow">Get started</span><h2 id="connect-title">Connected in four steps.</h2>
<p class="muted">Any client that speaks Streamable HTTP and MCP OAuth can connect. You need an AgentKit account; the sign-in happens in your browser, so no secret ever goes into a config file.</p>
${setupTerminal(v.mcp, v.issuerHost)}</div>
<ol class="steps">
<li><h3>Add the endpoint to your client</h3><p><b>Claude Code:</b> run this in your terminal.</p><pre class="cmd" tabindex="0"><code><span class="p">$</span> ${v.claudeCode}</code></pre></li>
<li><h3>Or use Claude Desktop, claude.ai or another client</h3><p>Add a custom connector (remote MCP server) with the endpoint below. Clients that read a JSON config usually accept the second form.</p><pre class="cmd" tabindex="0"><code>${v.mcp}</code></pre><pre tabindex="0"><code>${v.jsonConfig}</code></pre></li>
<li><h3>Sign in with AgentKit</h3><p>In Claude Code run <code>/mcp</code> and choose Authenticate (verified in the Claude desktop app; the CLI sign-in has not been run yet); other clients prompt on first use. Your browser opens <a href="${v.issuer}">${v.issuerHost}</a>; approve, and the client keeps the token.</p></li>
<li><h3>Check, then connect your servers</h3><p>Ask your agent to call <code>server_info</code> to see protocol versions, modules and your scopes. Then add your upstream MCP servers${v.consoleEnabled ? ' in the <a href="/console">console</a>' : ''} and let the agent find their tools with <code>mcp_search_tools</code>.</p></li>
</ol>
</div></section>`;
}

export function incomingSection(): string {
  const items = INCOMING_FEATURES.map(
    (item) => `<article>
<h3>${escapeHtml(item.name)} <span class="pill pill-incoming">incoming</span></h3>
<p>${escapeHtml(item.description)}</p>
<span class="issues">${item.issues
      .map((n) => `<a href="${REPOSITORY}/issues/${n}" aria-label="Issue ${n}">#${n}</a>`)
      .join('')}</span>
</article>`,
  ).join('\n');
  return `<section id="incoming" aria-labelledby="incoming-title"><div class="wrap">
<div class="section-head"><span class="eyebrow">Roadmap</span><h2 id="incoming-title">Incoming.</h2>
<p>Planned work, tracked in open issues. None of it is available yet; follow an issue for status.</p></div>
<div class="incoming">${items}</div>
</div></section>`;
}

export function faqSection(): string {
  const items = FAQ.map(
    (item, i) =>
      `<details${i === 0 ? ' open' : ''}><summary>${escapeHtml(item.question)}</summary><p>${escapeHtml(item.answer)}</p></details>`,
  ).join('\n');
  return `<section id="faq" aria-labelledby="faq-title"><div class="wrap">
<div class="section-head"><span class="eyebrow">FAQ</span><h2 id="faq-title">Questions, answered.</h2></div>
<div class="faq">${items}</div>
</div></section>`;
}

export function ctaSection(v: PageValues): string {
  return `<section aria-labelledby="cta-title"><div class="wrap"><div class="cta-band">
<div><h2 id="cta-title">Give your agents one front door.</h2><p>Add ${v.mcpHost} to your client, sign in with AgentKit, and bring your MCP servers behind policy and audit.</p></div>
<div class="actions"><a class="btn btn-light" href="#connect">Connect a client${ICONS.arrow}</a>${consoleButton(v, 'btn-outline')}<a class="btn btn-outline" href="${REPOSITORY}">${ICONS.github}GitHub</a></div>
</div></div></section>`;
}
