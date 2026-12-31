/**
 * A link such as `/console/connections/new?url=…` or `/console/databases/new?engine=…&name=…` fills
 * an add form and never submits it. The gateway brings the query back after sign-in (`loginHref`);
 * this tab also keeps it for a few minutes, read once, for a sign-in that ends somewhere else first.
 */
const KEY = 'akmcp-console-prefill';
const KEEP_MS = 15 * 60_000;
export const ADD_PATH = '/console/connections/new';
export const DATABASE_ADD_PATH = '/console/databases/new';

/** The pages a link may fill, each with the query parameters that fill it. */
const FILLS: Record<string, readonly string[]> = {
  [ADD_PATH]: ['url'],
  [DATABASE_ADD_PATH]: ['engine', 'name'],
};

const fills = (path: string, query: URLSearchParams) => (FILLS[path] ?? []).some((key) => query.has(key));

export function keepPrefill(pathname: string, search: string, now = Date.now()): void {
  if (!fills(pathname, new URLSearchParams(search))) return;
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ path: pathname, search, at: now }));
  } catch {
    // Storage may be unavailable; the person types the values instead.
  }
}

/** The query to fill the form at `path` with: the page's own, else the one kept through sign-in. */
export function takePrefill(query: URLSearchParams, path = ADD_PATH, now = Date.now()): URLSearchParams {
  let kept: string | null = null;
  try {
    kept = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
  } catch {
    return query;
  }
  if (fills(path, query) || !kept) return query;
  try {
    const saved = JSON.parse(kept) as { path: string; search: string; at: number };
    return saved.path === path && now - saved.at < KEEP_MS ? new URLSearchParams(saved.search) : query;
  } catch {
    return query;
  }
}
