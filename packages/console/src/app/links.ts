import type { SessionView } from './api.js';

/**
 * Links that leave the console. Each is checked to be an absolute http(s) URL before it becomes an
 * `href`, so an unexpected value can never turn into a `javascript:` or `data:` link.
 */

/** The URL when it is absolute http or https, else null. */
export function safeExternalUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The trusted approval page for one approval, exactly as an `approval_required` answer names it:
 * `{approvalPageUrl}/{id}?resource={resourceUrl}`. The console links here and never decides itself.
 */
export function approvalLink(session: Pick<SessionView, 'approvalPageUrl' | 'resourceUrl'>, id: string): string | null {
  const base = safeExternalUrl(session.approvalPageUrl);
  if (!base || !id) return null;
  const url = new URL(`${base.replace(/\/+$/, '')}/${encodeURIComponent(id)}`);
  url.searchParams.set('resource', session.resourceUrl);
  return url.href;
}
