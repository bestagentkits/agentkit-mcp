/**
 * A link such as `/console/connections/new?url=…` fills the add-server form. Sign-in returns to the
 * page without its query, so the query waits in this tab's storage for a few minutes and is read once.
 */
const KEY = 'akmcp-console-add-server';
const KEEP_MS = 15 * 60_000;
export const ADD_PATH = '/console/connections/new';

export function keepPrefill(pathname: string, search: string, now = Date.now()): void {
  if (pathname !== ADD_PATH || !new URLSearchParams(search).has('url')) return;
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ search, at: now }));
  } catch {
    // Storage may be unavailable; the person types the address instead.
  }
}

/** The query to fill the form with: the page's own, else the one kept through sign-in. */
export function takePrefill(query: URLSearchParams, now = Date.now()): URLSearchParams {
  let kept: string | null = null;
  try {
    kept = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
  } catch {
    return query;
  }
  if (query.has('url') || !kept) return query;
  try {
    const { search, at } = JSON.parse(kept) as { search: string; at: number };
    return now - at < KEEP_MS ? new URLSearchParams(search) : query;
  } catch {
    return query;
  }
}
