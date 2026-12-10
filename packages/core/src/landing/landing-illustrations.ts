/**
 * Inline SVG icons and HTML mockups for the landing page. Everything here is static markup coloured
 * by classes in landing-styles.ts (never `style` attributes, which the page's policy refuses), so
 * the illustrations follow light and dark mode with the rest of the page. Mockups show real tool
 * names and flows from this repository; they carry no figures, because none would be real.
 */

const icon = (paths: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const ICONS = {
  plug: icon('<path d="M9 2v6M15 2v6"/><path d="M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v5"/>'),
  shield: icon('<path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/>'),
  lock: icon('<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>'),
  book: icon('<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/><path d="M9 7h6"/>'),
  chart: icon('<path d="M4 20V4"/><path d="M4 20h16"/><path d="m7 15 4-4 3 3 5-6"/>'),
  robot: icon(
    '<rect x="5" y="8" width="14" height="11" rx="2"/><path d="M12 4v4"/><circle cx="9.5" cy="13" r="1"/><circle cx="14.5" cy="13" r="1"/><path d="M2 13v2M22 13v2"/>',
  ),
  arrow: icon('<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>'),
  github: icon(
    '<path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21"/>',
  ),
  console: icon('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M9 20V9"/>'),
  hand: icon(
    '<path d="M12 9V4.5a1.5 1.5 0 0 1 3 0V10"/><path d="M15 9.5a1.5 1.5 0 0 1 3 0V14a7 7 0 0 1-7 7 6 6 0 0 1-5-2.7L3.5 14a1.5 1.5 0 0 1 2.5-1.7L8 15V6.5a1.5 1.5 0 0 1 3 0V10"/>',
  ),
  check: icon('<path d="m5 12 5 5 9-10"/>'),
} as const;

/** The AgentKit mark, as the console draws it: the AK monogram on the brand gradient. */
export const BRAND_MARK = '<span class="brand-mark" aria-hidden="true">AK</span>';

/** Hero mockup: an agent finds a tool through the gateway and meets an approval gate. */
export function chatMockup(mcpHost: string): string {
  return `<div class="window" role="img" aria-label="Illustration: an agent searches tools through AgentKit MCP, and a deploy call waits for approval">
<div class="window-bar"><span class="dots"><i></i><i></i><i></i></span><span class="title">agentkit · ${mcpHost}</span></div>
<div class="window-body">
<div class="msg"><span class="avatar">You</span><div class="bubble">Find our deploy tool and ship the staging build.</div></div>
<div class="msg"><span class="avatar ai">AI</span><div class="tool"><div class="tool-head"><span>mcp_search_tools</span><span class="pill pill-ok">ok</span></div><div class="tool-body"><span class="k">query</span>: "deploy staging"</div></div></div>
<div class="msg"><span class="avatar ai">AI</span><div class="tool"><div class="tool-head"><span>mcp_call_tool · deploy</span><span class="pill pill-warn">held</span></div><div class="tool-body"><span class="k">arguments</span>: { "env": "staging" }</div></div></div>
<div class="msg"><span class="avatar ai">AI</span><div class="gate"><div class="gate-title">${ICONS.hand}approval_required</div><p>This tool waits for approval before it runs. Open the approval page from the link, decide once, and the call goes through.</p></div></div>
</div>
</div>
<div class="float-card" aria-hidden="true"><b>Policy checked</b><span class="pill pill-info">token audience</span> <span class="pill pill-info">scope</span> <span class="pill pill-warn">approve</span></div>`;
}

const wire = (d: string, slow = false): string => `<path class="d-wire${slow ? ' slow' : ''}" d="${d}"/>`;

/**
 * The signature diagram: clients on the left, the gateway's checkpoints in the middle and what it
 * reaches on the right. A wide layout for tablets and up, a stacked one for phones.
 */
export function flowDiagram(): string {
  const clients = ['Claude Code', 'Claude Desktop', 'Any MCP client'];
  const clientSubs = ['claude mcp add', 'custom connector', 'Streamable HTTP'];
  const targets = ['Upstream MCP servers', 'Skills', 'Artifacts & tasks'];
  const targetSubs = ['OAuth · API key · header', 'native + library', 'files · durable jobs'];
  const checks = ['OAuth sign-in', 'Scopes', 'Policy', 'Approvals', 'Quarantine', 'Audit'];

  const leftNodes = clients
    .map(
      (name, i) =>
        `<g><rect class="d-node" x="20" y="${70 + i * 110}" width="200" height="68" rx="12"/><text class="d-label" x="40" y="${100 + i * 110}">${name}</text><text class="d-sub" x="40" y="${122 + i * 110}">${clientSubs[i]}</text></g>`,
    )
    .join('');
  const rightNodes = targets
    .map(
      (name, i) =>
        `<g><rect class="d-node" x="760" y="${70 + i * 110}" width="220" height="68" rx="12"/><text class="d-label" x="780" y="${100 + i * 110}">${name}</text><text class="d-sub" x="780" y="${122 + i * 110}">${targetSubs[i]}</text></g>`,
    )
    .join('');
  const leftWires = [0, 1, 2]
    .map((i) => wire(`M220 ${104 + i * 110} C 290 ${104 + i * 110}, 300 214, 360 214`))
    .join('');
  const rightWires = [0, 1, 2]
    .map((i) => wire(`M640 214 C 700 214, 690 ${104 + i * 110}, 760 ${104 + i * 110}`, true))
    .join('');
  const checkPills = checks
    .map((name, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = 384 + col * 120;
      const y = 196 + row * 44;
      return `<g><rect class="d-check" x="${x}" y="${y}" width="112" height="32" rx="16"/><text class="d-check-label" x="${x + 56}" y="${y + 20.5}" text-anchor="middle">${name}</text></g>`;
    })
    .join('');

  const wide = `<svg class="flow-wide" viewBox="0 0 1000 420" role="img" aria-labelledby="flow-title flow-desc">
<title id="flow-title">How a request flows through AgentKit MCP</title>
<desc id="flow-desc">Claude Code, Claude Desktop and other MCP clients connect to one AgentKit MCP endpoint, which checks sign-in, scopes, policy, approvals, quarantine and audit before reaching upstream MCP servers, skills, artifacts and tasks.</desc>
<text class="d-col" x="20" y="44">YOUR CLIENTS</text><text class="d-col" x="500" y="44" text-anchor="middle">ONE ENDPOINT</text><text class="d-col" x="760" y="44">WHAT IT REACHES</text>
${leftWires}${rightWires}
${leftNodes}
<rect class="d-core" x="360" y="90" width="280" height="300" rx="20"/>
<text class="d-core-label" x="500" y="134" text-anchor="middle">AgentKit MCP</text>
<text class="d-sub" x="500" y="158" text-anchor="middle">/mcp · gateway checkpoints</text>
${checkPills}
${rightNodes}
<circle class="d-dot" cx="360" cy="214" r="4"/><circle class="d-dot" cx="640" cy="214" r="4"/>
</svg>`;

  const mobileStack = (items: string[], subs: string[], y0: number): string =>
    items
      .map(
        (name, i) =>
          `<g><rect class="d-node" x="20" y="${y0 + i * 62}" width="300" height="52" rx="10"/><text class="d-label" x="36" y="${y0 + 22 + i * 62}">${name}</text><text class="d-sub" x="36" y="${y0 + 40 + i * 62}">${subs[i]}</text></g>`,
      )
      .join('');
  const mobileChecks = checks
    .map((name, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      return `<g><rect class="d-check" x="${44 + col * 130}" y="${330 + row * 40}" width="122" height="30" rx="15"/><text class="d-check-label" x="${105 + col * 130}" y="${349.5 + row * 40}" text-anchor="middle">${name}</text></g>`;
    })
    .join('');
  const mobile = `<svg class="flow-mobile" viewBox="0 0 340 760" role="img" aria-label="Clients connect to one AgentKit MCP endpoint, which checks sign-in, scopes, policy, approvals, quarantine and audit before reaching upstream servers, skills, artifacts and tasks.">
<text class="d-col" x="20" y="20">YOUR CLIENTS</text>
${mobileStack(clients, clientSubs, 32)}
${wire('M170 218 L170 262')}
<rect class="d-core" x="20" y="262" width="300" height="214" rx="16"/>
<text class="d-core-label" x="170" y="296" text-anchor="middle">AgentKit MCP</text>
<text class="d-sub" x="170" y="316" text-anchor="middle">/mcp · gateway checkpoints</text>
${mobileChecks}
${wire('M170 476 L170 520', true)}
<text class="d-col" x="20" y="540">WHAT IT REACHES</text>
${mobileStack(targets, targetSubs, 552)}
</svg>`;

  return wide + mobile;
}

/** Console mockup: the approvals queue and connection health, with no invented figures. */
export function consoleMockup(gatewayHost: string): string {
  return `<div class="window" role="img" aria-label="Illustration of the web console: an approvals queue and upstream connection health">
<div class="window-bar"><span class="dots"><i></i><i></i><i></i></span><span class="title">${gatewayHost}/console</span></div>
<div class="console">
<div class="console-nav" aria-hidden="true"><span>Overview</span><span>Connections</span><span class="on">Approvals</span><span>Audit</span><span>Traces</span><span>Health</span></div>
<div class="console-main">
<h4>Approvals and tool reviews</h4>
<div class="rows">
<div class="row"><span class="name">deploy<small>held call · decided on the approval page</small></span><span class="mini-btns"><span class="yes">Open approval page</span></span></div>
<div class="row"><span class="name">create_issue<small>changed definition · quarantined</small></span><span class="mini-btns"><span>Review</span><span class="yes">Approve fingerprint</span></span></div>
</div>
<h4>Connections</h4>
<div class="rows">
<div class="row"><span class="name">issue-tracker<small>OAuth · hybrid profile</small></span><span class="pill pill-ok">healthy</span></div>
<div class="row"><span class="name">docs-search<small>API key · on demand</small></span><span class="pill pill-ok">healthy</span></div>
<div class="row"><span class="name">deploy-bot<small>OAuth · sign-in needed</small></span><span class="pill pill-warn">action needed</span></div>
</div>
</div>
</div>
</div>
<p class="caption">Illustration. Connection names are examples.</p>`;
}

/** Terminal mockup for the setup steps: commands only, no invented output. */
export function setupTerminal(mcp: string, issuerHost: string): string {
  return `<div class="window term sticky-term" role="img" aria-label="Terminal: add AgentKit MCP to Claude Code, authenticate, then call server_info">
<div class="window-bar"><span class="dots"><i></i><i></i><i></i></span><span class="title">~ zsh</span></div>
<pre><code><span class="dim"># 1 · add the gateway</span>
<span class="p">$</span> claude mcp add --transport http agentkit \\
    ${mcp}

<span class="dim"># 2 · inside Claude Code</span>
<span class="p">&gt;</span> /mcp  <span class="dim">→ agentkit → Authenticate</span>
<span class="warn">↗</span> <span class="dim">browser opens</span> ${issuerHost} <span class="dim">sign-in</span>

<span class="dim"># 3 · check what you can reach</span>
<span class="p">&gt;</span> call server_info
<span class="ok">✓</span> <span class="dim">protocol versions · modules · your scopes</span></code></pre>
</div>`;
}
