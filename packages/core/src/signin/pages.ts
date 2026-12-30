import { PROVIDER_NAMES, type ProviderId, SIGNIN_PATH } from './config.js';

/** The server-rendered sign-in, consent and approval pages. No script; every value is escaped. */

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = `
:root{color-scheme:light dark;--bg:#f9fafb;--card:#fff;--text:#1c252e;--muted:#637381;--line:#e5e8eb;--primary:#1c252e;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#141a21;--card:#1c252e;--text:#fff;--muted:#919eab;--line:#2d3843;--primary:#fff;--on:#1c252e}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--text);font:15px/1.6 "Public Sans",system-ui,sans-serif}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:32px;box-shadow:0 12px 24px -4px rgba(145,158,171,.12)}
h1{margin:0 0 8px;font-size:22px;line-height:1.3}
p,li{color:var(--muted)}
strong{color:var(--text)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--bg);border-radius:8px;padding:12px;font-size:13px;max-height:240px;overflow:auto}
code{overflow-wrap:anywhere}
.button{display:block;width:100%;margin-top:12px;padding:12px;border-radius:8px;border:1px solid var(--primary);background:var(--primary);color:var(--on);font:inherit;font-weight:700;text-align:center;text-decoration:none;cursor:pointer}
.button.secondary{background:transparent;color:var(--text);border-color:var(--line)}
.button:focus-visible{outline:3px solid #2065d1;outline-offset:2px}
`;

export interface Page {
  body: string;
  /**
   * The form's answer redirects to the client's address, which `form-action` cannot express for
   * every client (IPv6 loopback, a callback that redirects again), so such a page sets none.
   */
  redirectsAway?: boolean;
}

export function pageResponse(page: Page, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentKit MCP sign-in</title><style>${STYLE}</style></head><body><main>${page.body}</main></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'${page.redirectsAway ? '' : "; form-action 'self'"}`,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      },
    },
  );
}

export function messagePage(title: string, message: string, detail?: string): Page {
  return {
    body: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${detail ? `<p><code>${escapeHtml(detail)}</code></p>` : ''}`,
  };
}

export function chooserPage(flow: string, providers: ProviderId[], purpose: string): Page {
  const buttons = providers
    .map(
      (id) =>
        `<a class="button" href="${SIGNIN_PATH}/start/${id}?flow=${encodeURIComponent(flow)}">Continue with ${PROVIDER_NAMES[id]}</a>`,
    )
    .join('');
  return { body: `<h1>Sign in</h1><p>${escapeHtml(purpose)}</p>${buttons}` };
}

const SCOPE_TEXT: Record<string, string> = {
  'skills:read': 'Read skills',
  'skills:install': 'Install skills into your library',
  'skills:toggle': 'Turn your skills on or off',
  'mcp:discover': 'See the tools of your connected servers',
  'mcp:invoke': 'Use the tools of your connected servers',
};

export interface Consent {
  ticket: string;
  client: string;
  redirectUri: string;
  account: string;
  scopes: string[];
}

export function consentPage(consent: Consent): Page {
  const target = new URL(consent.redirectUri);
  const web = target.protocol === 'https:' || target.protocol === 'http:';
  const where = web ? target.host : `an app on this device (${target.protocol})`;
  const list = consent.scopes.map((scope) => `<li>${escapeHtml(SCOPE_TEXT[scope] ?? scope)}</li>`).join('');
  return {
    redirectsAway: true,
    body: `<h1>Allow ${escapeHtml(consent.client)}?</h1>
<p>Signed in as <strong>${escapeHtml(consent.account)}</strong>. After you allow it, you return to <strong>${escapeHtml(where)}</strong>.</p>
<p>It will be able to:</p><ul>${list}</ul>
<form method="post" action="${SIGNIN_PATH}/consent">
<input type="hidden" name="ticket" value="${escapeHtml(consent.ticket)}">
<button class="button" name="decision" value="allow">Allow</button>
<button class="button secondary" name="decision" value="deny">Cancel</button>
</form>`,
  };
}

export interface HeldCall {
  ticket: string;
  server: string;
  tool: string;
  arguments: string | null;
  notes: string[];
}

export function approvalPage(call: HeldCall): Page {
  return {
    body: `<h1>Allow this call?</h1>
<p><strong>${escapeHtml(call.tool)}</strong> on <strong>${escapeHtml(call.server)}</strong></p>
${call.notes.map((note) => `<p>${escapeHtml(note)}</p>`).join('')}
${call.arguments === null ? '<p>The arguments are too large to show.</p>' : `<pre>${escapeHtml(call.arguments)}</pre>`}
<form method="post" action="${SIGNIN_PATH}/approvals">
<input type="hidden" name="ticket" value="${escapeHtml(call.ticket)}">
<button class="button" name="decision" value="approved">Approve</button>
<button class="button secondary" name="decision" value="denied">Deny</button>
</form>`,
  };
}
