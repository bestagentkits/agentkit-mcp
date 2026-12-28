// The frame page at open.<domain>: ours, static, and never agent content. The app's label and the grant
// stand behind `#`, which browsers do not send, so the Worker cannot know which app a visit is for.
import { LABEL_PATTERN } from './label.js';
import { own } from './pages.js';

export const POLL_MS = 5_000;

/** The exact flags of the frame: no pop-ups, downloads or navigation of the tab. */
export const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals';

const HTML = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Preview</title>
<link rel="stylesheet" href="/frame.css">
<header><strong id="title">Unreviewed preview</strong> <span id="warning">Made by the agent and not reviewed. It may send out what it shows. Do not enter passwords.</span></header>
<main><p id="status" role="status">Opening the preview…</p></main>
<noscript><p>This page needs JavaScript.</p></noscript>
<script src="/frame.js"></script>
</html>
`;

const CSS = `:root { color-scheme: light dark; font: 15px/1.4 system-ui, sans-serif; }
html, body { margin: 0; height: 100%; }
body { display: flex; flex-direction: column; height: 100vh; height: 100dvh; }
header { flex: none; padding: 8px 12px; background: #ffe8a3; color: #2b2100; border-bottom: 1px solid #b38f00; overflow-wrap: anywhere; }
main { flex: 1; display: flex; flex-direction: column; min-height: 0; }
#status { margin: 16px 12px; }
#status:empty { display: none; }
iframe { flex: 1; width: 100%; min-height: 0; border: 0; background: #fff; color-scheme: light; }
iframe:focus-visible { outline: 3px solid Highlight; outline-offset: -3px; }
@media (prefers-color-scheme: dark) { header { background: #3d3000; color: #ffefbd; border-color: #8a7000; } }
`;

export const SCRIPT = `'use strict';
(() => {
  const TEXT = {
    en: {
      title: 'Unreviewed preview',
      warning: 'Made by the agent and not reviewed. It may send out what it shows. Do not enter passwords.',
      opening: 'Opening the preview…',
      closed: 'This preview is closed. Go back to the run to open it again.',
      frame: 'Preview of the app',
    },
    vi: {
      title: 'Bản xem trước chưa kiểm duyệt',
      warning: 'Do agent tạo ra và chưa được kiểm duyệt. Nội dung hiển thị có thể bị gửi ra ngoài. Đừng nhập mật khẩu.',
      opening: 'Đang mở bản xem trước…',
      closed: 'Bản xem trước này đã đóng. Quay lại trang lượt chạy để mở lại.',
      frame: 'Bản xem trước ứng dụng',
    },
  };
  const language = String(navigator.language).toLowerCase().startsWith('vi') ? 'vi' : 'en';
  const text = TEXT[language];
  const hash = new URLSearchParams(location.hash.slice(1));
  const label = hash.get('app') || '';
  const known = new RegExp('__LABEL__').test(label);
  // The app stays in the address, so that a reload finds it again; its label is no secret. The grant goes.
  history.replaceState(null, '', location.pathname + (known ? '#app=' + label : ''));
  addEventListener('hashchange', () => location.reload());
  document.documentElement.lang = language;
  document.title = text.title;
  document.getElementById('title').textContent = text.title;
  document.getElementById('warning').textContent = text.warning;
  const status = document.getElementById('status');
  status.textContent = text.opening;

  let frame = null;
  let over = false;
  let timer;
  let asking = false;
  const close = () => {
    over = true;
    clearTimeout(timer);
    if (frame) frame.remove();
    frame = null;
    status.textContent = text.closed;
  };

  // Null after a reload: then the session cookie of the app's address has to carry the visit.
  const grant = hash.get('grant');
  if (
    !location.hostname.startsWith('open.') ||
    !known ||
    (grant !== null && !/^[A-Za-z0-9_-]{32,128}$/.test(grant))
  ) return close();
  const domain = location.hostname.slice('open.'.length);
  const app = 'https://' + label + '.' + domain;

  // Cookies for the whole domain can come from another preview. Remove what script can see.
  for (const pair of document.cookie.split(';')) {
    // Only the space after the semicolon goes: a Unicode space is part of the name.
    const name = pair.split('=')[0].replace(/^ /, '');
    if (!name) continue;
    for (const scope of ['', '; Domain=' + domain]) {
      document.cookie = name + '=; Max-Age=0; Path=/; Secure' + scope;
    }
  }

  // Added before any frame exists. It and the response header both apply, so the narrower one decides.
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = 'frame-src ' + app + '; connect-src ' + app;
  document.head.appendChild(policy);

  const call = (path, init) =>
    fetch(app + path, {
      ...init,
      mode: 'cors',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });

  const isOpen = async () => {
    const answer = await call('/.preview/status');
    return answer.status === 200 && (await answer.json()).open === true;
  };

  const poll = async () => {
    if (over || asking) return;
    asking = true;
    clearTimeout(timer);
    let open = false;
    try {
      open = await isOpen();
    } catch {}
    asking = false;
    if (!open) return close();
    timer = setTimeout(poll, __POLL__);
  };

  (async () => {
    try {
      const admitted =
        grant === null
          ? await isOpen()
          : (await call('/.preview/session', { method: 'POST', body: grant })).status === 204;
      if (!admitted) return close();
    } catch {
      return close();
    }
    frame = document.createElement('iframe');
    frame.setAttribute('sandbox', '__SANDBOX__');
    // The app's address lets this load in only when the browser names this origin as its source.
    frame.setAttribute('referrerpolicy', 'origin');
    frame.title = text.frame;
    frame.src = app + '/.preview/enter';
    status.textContent = '';
    status.parentNode.appendChild(frame);
    timer = setTimeout(poll, __POLL__);
  })();

  // A suspended tab runs no timers; ask as soon as it is seen again.
  document.addEventListener('visibilitychange', () => {
    if (frame && document.visibilityState === 'visible') poll();
  });
  addEventListener('pageshow', () => {
    if (frame) poll();
  });
})();
`
  .replace('__LABEL__', LABEL_PATTERN)
  .replace('__SANDBOX__', SANDBOX)
  .replaceAll('__POLL__', String(POLL_MS));

/** The response policy. The script narrows `frame-src` and `connect-src` to the one app. */
export const framePolicy = (domain: string) =>
  [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    `connect-src https://*.${domain}`,
    `frame-src https://*.${domain}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

export function framePage(request: Request, path: string, domain: string): Response | null {
  const files: Record<string, [body: string, type: string]> = {
    '/': [HTML, 'text/html; charset=utf-8'],
    '/frame.js': [SCRIPT, 'text/javascript; charset=utf-8'],
    '/frame.css': [CSS, 'text/css; charset=utf-8'],
  };
  const file = Object.hasOwn(files, path) ? files[path] : undefined;
  if (!file || (request.method !== 'GET' && request.method !== 'HEAD')) return null;
  return own(request.method === 'HEAD' ? null : file[0], 200, file[1], {
    'content-security-policy': framePolicy(domain),
    // No window that opened this page, or that it opens, can reach it.
    'cross-origin-opener-policy': 'same-origin',
  });
}
