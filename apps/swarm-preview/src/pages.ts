// The Worker's own answers. None of them contains anything a visitor or an app sent.
import { POLICY_HEADERS } from './headers.js';

const strict = (ancestors: string) =>
  `default-src 'none'; frame-ancestors ${ancestors}; base-uri 'none'; form-action 'none'`;

export function own(
  body: string | null,
  status: number,
  type = 'text/plain; charset=utf-8',
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { ...POLICY_HEADERS, 'content-security-policy': strict("'none'"), 'content-type': type, ...extra },
  });
}

/**
 * An error answer. On an app's address `ancestors` names our frame, the only place an app is shown in, so
 * that the person reads the answer there instead of the browser's own error page.
 */
function failure(text: string, status: number, ancestors = "'none'", extra: Record<string, string> = {}): Response {
  return own(text, status, undefined, { 'content-security-policy': strict(ancestors), ...extra });
}

/**
 * One answer for every closed, old or unauthorised address, so that it tells them not apart. An address with
 * a wrong tag can be told apart, because no frame may show its answer. That reveals nothing else.
 */
export const refused = (ancestors?: string) =>
  failure('This preview is not available. Go back to the run.\n', 404, ancestors);
export const unreachable = (ancestors?: string) => failure('The preview server did not answer.\n', 502, ancestors);
export const limited = (ancestors?: string) =>
  failure('This preview is at its limit. Try again later.\n', 429, ancestors, { 'retry-after': '5' });
export const foreignRedirect = (ancestors?: string) =>
  failure('The app tried to leave the preview. That is not allowed.\n', 502, ancestors);

/** Loads the app from its own address, so that every later request is same-origin. */
export const enter = (frameOrigin: string) =>
  own('<!doctype html><meta http-equiv="refresh" content="0;url=/">', 200, 'text/html; charset=utf-8', {
    'content-security-policy': `default-src 'none'; frame-ancestors ${frameOrigin}`,
  });

/** `domain` passed the handler's check, so it holds nothing that HTML would read as markup. */
export const about = (domain: string) =>
  own(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Preview domain</title>
<h1>Previews of work in progress</h1>
<p>This domain shows private previews of apps that AI agents are building for their owners. The apps are not
reviewed. Never enter a password here.</p>
<p>Report abuse to <a href="mailto:abuse@${domain}">abuse@${domain}</a>.</p>
<p lang="vi">Tên miền này hiển thị bản xem trước riêng tư của ứng dụng mà agent AI đang dựng cho chủ của nó.
Các ứng dụng này chưa được kiểm duyệt. Đừng nhập mật khẩu ở đây. Báo cáo lạm dụng:
<a href="mailto:abuse@${domain}">abuse@${domain}</a>.</p>
</html>
`,
    200,
    'text/html; charset=utf-8',
  );
