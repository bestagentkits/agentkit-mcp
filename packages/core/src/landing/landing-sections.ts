import { FAQ, INCOMING_FEATURES, SHIPPED_FEATURE_GROUPS, USE_CASES } from './landing-content.js';
import { chatMockup, consoleMockup, ICONS } from './landing-illustrations.js';
import { gatewayScene } from './landing-iso-scene.js';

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

const pad = (n: number): string => String(n).padStart(2, '0');

/** The section kicker, e.g. "01 · How it works". */
const kicker = (n: number, text: string): string => `<p class="kicker">${pad(n)} · ${text}</p>`;

export function heroSection(v: PageValues): string {
  return `<section class="hero" aria-labelledby="hero-title">
<div class="hero-art">${gatewayScene()}</div>
<div class="wrap hero-copy">
<p class="eyebrow"><span class="dot" aria-hidden="true"></span><span>Open-source MCP gateway · Apache-2.0</span></p>
<h1 id="hero-title" class="h1"><span class="h1-a">Every tool your agents use,</span> <span class="h1-b">one endpoint.</span></h1>
<p class="hero-sub">AgentKit MCP sits between your MCP client and the servers, skills and files it needs. Sign in once with your AgentKit account; Claude and any other MCP client reach all of it through one OAuth-protected endpoint, with policy, approvals and an audit trail in between.</p>
<div class="cta-row">
<a class="btn btn-primary btn-lg" href="#connect">Connect a client${ICONS.arrow}</a>
${consoleButton(v, 'btn-ghost btn-lg')}
</div>
<a class="textlink" href="${REPOSITORY}"><span>View the source on GitHub</span></a>
</div>
<div class="wrap endpoint-strip">
<span class="strip-label">Endpoint</span><code>${v.mcp}</code>
<span class="strip-label">Sign-in via</span><a href="${v.issuer}">${v.issuerHost}</a>
</div>
</section>`;
}

export function flowSection(v: PageValues): string {
  const checkpoints = [
    [
      'Sign-in and scopes',
      'Your AgentKit account signs you in with OAuth, and every request is checked against the scopes you granted.',
    ],
    ['Policy and approvals', 'Policies allow, deny or hold each tool; a held call runs only after you approve it.'],
    ['Quarantine', 'A tool whose definition changed waits until you approve its new fingerprint.'],
    ['Audit', 'Every decision is written to the audit trail, with traces you can follow later.'],
  ]
    .map(
      ([title, text], i) =>
        `<li><span class="num" aria-hidden="true">${pad(i + 1)}</span><div><h3>${escapeHtml(title ?? '')}</h3><p>${escapeHtml(text ?? '')}</p></div></li>`,
    )
    .join('');
  return `<section id="how" class="band" aria-labelledby="how-title"><div class="wrap split">
<div>${kicker(1, 'How it works')}
<h2 id="how-title" class="h2">Every call passes the same checkpoints.</h2>
<p class="lead">Your clients talk to one endpoint. Before anything reaches an upstream server, a skill or a file, the gateway checks who you are, what you granted, what your policy says and whether the tool changed, and writes it all down.</p>
<ol class="pains">${checkpoints}</ol></div>
<div class="sticky">${chatMockup(v.mcpHost)}</div>
</div></section>`;
}

export function useCasesSection(): string {
  const cards = USE_CASES.map(
    (c) => `<article class="case">
<p class="case-top"><span class="case-icon">${ICONS[c.icon]}</span><span class="who">${escapeHtml(c.audience)}</span></p>
<h3>${escapeHtml(c.title)}</h3>
<p>${escapeHtml(c.description)}</p>
<p class="snippet"><b aria-hidden="true">›</b> ${escapeHtml(c.snippet)}</p>
</article>`,
  ).join('\n');
  return `<section id="use-cases" class="band band-solid" aria-labelledby="use-cases-title"><div class="wrap">
${kicker(2, 'Use cases')}
<h2 id="use-cases-title" class="h2 h2-xl">What people use it for.</h2>
<p class="lead">Jobs the gateway does today, each with the tool or setting that does it.</p>
<div class="cases">${cards}</div>
</div></section>`;
}

export function connectSection(v: PageValues): string {
  return `<section id="connect" class="band" aria-labelledby="connect-title"><div class="wrap split">
<div><div class="sticky">${kicker(3, 'Get started')}
<h2 id="connect-title" class="h2">Connected in four steps.</h2>
<p class="lead">Any client that speaks Streamable HTTP and MCP OAuth should be able to connect. You need an AgentKit account; the sign-in happens in your browser, so no secret ever goes into a config file.</p>
<div class="cta-row"><a class="btn btn-ghost" href="${v.issuer}">Open AgentKit sign-in${ICONS.arrow}</a></div></div></div>
<ol class="steps">
<li><span class="num" aria-hidden="true">01</span><div><h3>Add the endpoint to your client</h3><p><b>Claude Code:</b> run this in your terminal.</p><pre class="cmd-line" tabindex="0"><code><span class="cmd-slash">$</span> ${v.claudeCode}</code></pre></div></li>
<li><span class="num" aria-hidden="true">02</span><div><h3>Or use Claude Desktop, claude.ai or another client</h3><p>Add a custom connector (remote MCP server) with the endpoint below. Clients that read a JSON config usually accept the second form.</p><pre class="cmd-line" tabindex="0"><code>${v.mcp}</code></pre><pre class="code" tabindex="0"><code>${v.jsonConfig}</code></pre></div></li>
<li><span class="num" aria-hidden="true">03</span><div><h3>Sign in with AgentKit</h3><p>In Claude Code run <code>/mcp</code> and choose Authenticate (verified in the Claude desktop app; the CLI sign-in has not been run yet); other clients prompt on first use. Your browser opens <a href="${v.issuer}">${v.issuerHost}</a>; approve, and the client keeps the token.</p></div></li>
<li><span class="num" aria-hidden="true">04</span><div><h3>Check, then connect your servers</h3><p>Ask your agent to call <code>server_info</code> to see protocol versions, modules and your scopes. Then add your upstream MCP servers${v.consoleEnabled ? ' in the <a href="/console">console</a>' : ''} and let the agent find their tools with <code>mcp_search_tools</code>.</p></div></li>
</ol>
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
    .map(([title, rest]) => `<li><span><b>${escapeHtml(title ?? '')}</b> ${escapeHtml(rest ?? '')}</span></li>`)
    .join('');
  const cta = v.consoleEnabled
    ? `<div class="cta-row"><a class="btn btn-primary" href="/console">${ICONS.console}Open the console</a></div>`
    : '<p class="fine">This instance does not serve the console.</p>';
  return `<section id="console" class="band band-solid" aria-labelledby="console-title"><div class="wrap showcase">
<div>${kicker(4, 'Web console')}
<h2 id="console-title" class="h2">Run your gateway from the browser.</h2>
<p class="lead">Sign in with your AgentKit account and manage your connections, tool reviews and diagnostics, without editing a config file.</p>
<ul class="callouts">${items}</ul>${cta}</div>
${v.consoleEnabled ? `<div>${consoleMockup(v.mcpHost)}</div>` : ''}
</div></section>`;
}

export function featuresSection(): string {
  const groups = SHIPPED_FEATURE_GROUPS.map(
    (group, i) => `<div class="value">
<dt><span class="value-no">${pad(i + 1)}</span>${escapeHtml(group.title)}</dt>
<dd><ul>${group.items
      .map((item) => `<li><strong>${escapeHtml(item.name)}.</strong> ${escapeHtml(item.description)}</li>`)
      .join('')}</ul></dd>
</div>`,
  ).join('\n');
  return `<section id="features" class="band" aria-labelledby="features-title"><div class="wrap">
${kicker(5, 'Everything it does today')}
<h2 id="features-title" class="h2 h2-xl">The full feature list.</h2>
<p class="lead">All of this ships now. Some features are optional modules an operator turns on; the <code>server_info</code> tool lists what this instance runs, and the <a href="${REPOSITORY}">repository</a> documents each one.</p>
<dl class="values">${groups}</dl>
</div></section>`;
}

export function incomingSection(): string {
  const items = INCOMING_FEATURES.map(
    (item) => `<li>
<p class="tag-badge">Incoming</p>
<h3>${escapeHtml(item.name)}</h3>
<p>${escapeHtml(item.description)}</p>
<p class="issues">${item.issues
      .map((n) => `<a href="${REPOSITORY}/issues/${n}" aria-label="Issue ${n}">#${n}</a>`)
      .join('')}</p>
</li>`,
  ).join('\n');
  return `<section id="incoming" class="band band-solid" aria-labelledby="incoming-title"><div class="wrap">
${kicker(6, 'Roadmap')}
<h2 id="incoming-title" class="h2 h2-xl">Incoming.</h2>
<p class="lead">Planned work, tracked in open issues. None of it is available yet; follow an issue for status.</p>
<ul class="tags">${items}</ul>
</div></section>`;
}

export function faqSection(): string {
  const items = FAQ.map(
    (item, i) =>
      `<details${i === 0 ? ' open' : ''}><summary>${escapeHtml(item.question)}</summary><p>${escapeHtml(item.answer)}</p></details>`,
  ).join('\n');
  return `<section id="faq" class="band" aria-labelledby="faq-title"><div class="wrap split">
<div>${kicker(7, 'FAQ')}<h2 id="faq-title" class="h2">Questions, answered.</h2>
<p class="lead lead-narrow">Something missing? Open an issue in the <a href="${REPOSITORY}">repository</a>.</p></div>
<div class="faq">${items}</div>
</div></section>`;
}

export function ctaSection(v: PageValues): string {
  return `<section class="dawn" aria-labelledby="cta-title"><div class="wrap center">
<p class="kicker">Start now</p>
<h2 id="cta-title" class="h2 h2-xl">Give your agents one front door.</h2>
<p class="lead">Add ${v.mcpHost} to your client, sign in with AgentKit, and bring your MCP servers behind policy and audit.</p>
<div class="cta-row"><a class="btn btn-primary btn-lg" href="#connect">Connect a client${ICONS.arrow}</a>${consoleButton(v, 'btn-ghost btn-lg')}<a class="btn btn-ghost btn-lg" href="${REPOSITORY}">${ICONS.github}GitHub</a></div>
</div></section>`;
}
