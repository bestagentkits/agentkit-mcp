import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { GatewayConfig } from '../config.js';
import { logFailure } from '../observability/log-line.js';
import {
  CONSOLE_PATH,
  type ConsoleSealer,
  type ConsoleSession,
  consoleCookie,
  OAUTH_FINISH_PATH,
  type OAuthFinishState,
  oauthFinishCookie,
  readConsoleCookie,
  readOAuthFinishCookie,
} from './session.js';

/**
 * Finishing an upstream OAuth authorization in the browser (issue #199).
 *
 * The callback's confirm step seals the flow's one-time confirmation code into an HttpOnly cookie
 * and sends the browser here. The code is redeemed through the management API
 * (`POST /connections/{id}/oauth/complete`) with the person's own console session token, and only
 * when that session's subject is the flow's owner. That keeps the protection the hand-typed code
 * gave: someone who receives another user's authorization link and approves it can never sign in
 * as that user, so their account is never attached; and the code itself never reaches the page.
 *
 * `GET` never changes anything: it renders a form that submits itself (a hashed inline script, with
 * a button as fallback). The `POST` is same-origin, so the SameSite=Strict session cookie is sent
 * even when the browser came back through a cross-site redirect chain from signing in.
 */
export interface OAuthFinishDeps {
  config: GatewayConfig;
  finishSealer: ConsoleSealer<OAuthFinishState>;
  currentSession: (c: Context) => Promise<ConsoleSession | null>;
  needsRefresh: (session: ConsoleSession) => boolean;
  refresh: (session: ConsoleSession) => Promise<{ session: ConsoleSession; sealed: string } | 'ended' | 'unavailable'>;
  dispatch: (request: Request, c: Context) => Promise<Response>;
  now: () => number;
  /** The origins the console accepts requests from (`consoleOrigins`). */
  origins: readonly string[];
}

const AUTO_SUBMIT = 'document.forms[0].submit()';
let autoSubmitHash: Promise<string> | undefined;

/** CSP source of {@link AUTO_SUBMIT}: the only script any finish page may run. */
function autoSubmitSource(): Promise<string> {
  autoSubmitHash ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(AUTO_SUBMIT)).then((digest) => {
    let binary = '';
    for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
    return `'sha256-${btoa(binary)}'`;
  });
  return autoSubmitHash;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

interface PageOptions {
  /** A same-origin form posting to the finish route. */
  form?: { button: string; autoSubmit?: boolean };
  /** A link (same origin) shown as a button. */
  link?: { href: string; label: string };
}

async function render(
  c: Context,
  status: ContentfulStatusCode,
  title: string,
  paragraphs: readonly string[],
  options: PageOptions = {},
): Promise<Response> {
  const { form, link } = options;
  const script = form?.autoSubmit ? await autoSubmitSource() : null;
  const text = paragraphs.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
  const formHtml = form
    ? `<form method="post" action="${OAUTH_FINISH_PATH}"><button type="submit">${escapeHtml(form.button)}</button></form>`
    : '';
  const linkHtml = link ? `<p><a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>` : '';
  const scriptHtml = script ? `<script>${AUTO_SUBMIT}</script>` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1>${text}${formHtml}${linkHtml}${scriptHtml}</body></html>`;
  return c.body(html, status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src ${script ?? "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    // Not `no-referrer`: under it browsers send `Origin: null` on the form post, which the finish
    // check refuses. The URL carries nothing secret, and nothing leaves this origin.
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store, no-transform',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
}

const SIGN_IN_HREF = `${CONSOLE_PATH}/login?return_to=${encodeURIComponent(OAUTH_FINISH_PATH)}`;

/** Registers `GET` and `POST` {@link OAUTH_FINISH_PATH}; call before the console's page fallback. */
export function registerOAuthFinishRoutes(app: Hono, deps: OAuthFinishDeps): void {
  const { config, finishSealer, now } = deps;
  const brand = config.signin ? '' : 'AgentKit ';
  const origin = new URL(config.resourceUrl).origin;
  /**
   * Only this gateway's pages may submit the finish form: an accepted `Origin`, or, where a browser
   * sends none or `null`, a `Sec-Fetch-Site: same-origin` (which page scripts cannot set).
   */
  const sameOrigin = (c: Context) => {
    const sent = c.req.header('origin');
    const site = c.req.header('sec-fetch-site');
    if (site !== undefined && site !== 'same-origin') return false;
    if (sent !== undefined && sent !== 'null') return deps.origins.includes(sent);
    return site === 'same-origin';
  };

  const pending = async (c: Context) => {
    const raw = readOAuthFinishCookie(c.req.raw, config.resourceUrl);
    return raw ? finishSealer.open(raw, now()) : null;
  };
  const clearFinish = (c: Context) =>
    c.header('Set-Cookie', oauthFinishCookie(config.resourceUrl, null), { append: true });
  const nothingPending = (c: Context) => {
    if (readOAuthFinishCookie(c.req.raw, config.resourceUrl)) clearFinish(c);
    return render(c, 400, 'Nothing to finish', [
      'This authorization expired or was already finished. Start the authorization again from your agent or the console.',
    ]);
  };
  const signIn = (c: Context, finish: OAuthFinishState, reason: string) =>
    render(
      c,
      200,
      'Sign in to finish',
      [
        `${reason} Sign in with the ${brand}account that is connecting "${finish.connectionName}"; you come straight back here and the connection finishes by itself.`,
      ],
      { link: { href: SIGN_IN_HREF, label: config.signin ? 'Sign in' : 'Sign in with AgentKit' } },
    );

  app.get(OAUTH_FINISH_PATH, async (c) => {
    const finish = await pending(c);
    if (!finish) return nothingPending(c);
    return render(c, 200, 'Finishing the connection', [`Connecting "${finish.connectionName}"…`], {
      form: { button: 'Finish connecting', autoSubmit: true },
    });
  });

  app.post(OAUTH_FINISH_PATH, async (c) => {
    if (!sameOrigin(c)) {
      return render(c, 403, 'Request refused', ['This page can only be submitted from this gateway.']);
    }
    const finish = await pending(c);
    if (!finish) return nothingPending(c);

    let session = await deps.currentSession(c);
    let sessionCleared = false;
    if (session && deps.needsRefresh(session)) {
      const renewed = await deps.refresh(session);
      if (renewed === 'unavailable') {
        return render(c, 503, 'Try again', ['Your sign-in could not be renewed right now. Try again in a moment.'], {
          form: { button: 'Try again' },
        });
      }
      if (renewed === 'ended') {
        c.header('Set-Cookie', consoleCookie(config.resourceUrl, null), { append: true });
        sessionCleared = true;
        session = null;
      } else {
        session = renewed.session;
        c.header('Set-Cookie', consoleCookie(config.resourceUrl, renewed.sealed, renewed.session.expiresAt - now()), {
          append: true,
        });
      }
    }
    if (!session) {
      if (!sessionCleared && readConsoleCookie(c.req.raw, config.resourceUrl)) {
        c.header('Set-Cookie', consoleCookie(config.resourceUrl, null), { append: true });
      }
      return signIn(c, finish, 'One last check that it is really you.');
    }
    if (session.subject !== finish.owner) {
      // Never attached, and the pending finish is kept so the owner can still sign in and finish.
      return render(
        c,
        403,
        'Different account',
        [
          `You are signed in with a different ${brand}account than the one connecting "${finish.connectionName}", so nothing was connected.`,
          'If someone sent you this link, close this window: finishing would let them use your account. If you started it yourself, sign in with the account you started it from.',
        ],
        { link: { href: SIGN_IN_HREF, label: 'Sign in with another account' } },
      );
    }

    let answer: Response;
    try {
      answer = await deps.dispatch(
        new Request(new URL(`/api/v1/connections/${encodeURIComponent(finish.connectionId)}/oauth/complete`, origin), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${session.token}`,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ code: finish.code }),
        }),
        c,
      );
    } catch (error) {
      logFailure('console', 'oauth_finish_failed', error);
      return render(c, 503, 'Try again', ['The gateway could not finish the connection right now.'], {
        form: { button: 'Try again' },
      });
    }
    let body: { error?: unknown; message?: unknown; connection?: { name?: unknown } } = {};
    try {
      body = (await answer.json()) as typeof body;
    } catch {
      body = {};
    }
    const message = typeof body.message === 'string' ? body.message : '';
    if (answer.status === 200) {
      clearFinish(c);
      if (typeof body.error === 'string') {
        return render(c, 200, 'Authorized', [
          `"${finish.connectionName}" is authorized, but its first test failed: ${message || body.error}.`,
          'You can close this tab; check the connection from your agent or the console.',
        ]);
      }
      return render(c, 200, 'Connected', [
        `"${finish.connectionName}" is connected. You can close this tab and go back to your agent.`,
      ]);
    }
    if (answer.status === 401) {
      c.header('Set-Cookie', consoleCookie(config.resourceUrl, null), { append: true });
      return signIn(c, finish, 'Your sign-in has ended.');
    }
    if (answer.status === 429 || answer.status === 503) {
      return render(c, answer.status, 'Try again', [message || 'The gateway is busy.'], {
        form: { button: 'Try again' },
      });
    }
    if (answer.status === 403) {
      return render(c, 403, 'Not allowed', [
        message || 'Your sign-in may not finish this connection.',
        'Sign in with a session that can manage connections.',
      ]);
    }
    // Unknown, expired or spent flow, deleted connection, failed exchange: nothing left to retry.
    clearFinish(c);
    return render(
      c,
      answer.status >= 400 && answer.status < 600 ? (answer.status as ContentfulStatusCode) : 400,
      'Authorization failed',
      [
        message || 'The authorization could not be finished.',
        'Start the authorization again from your agent or the console.',
      ],
    );
  });
}
