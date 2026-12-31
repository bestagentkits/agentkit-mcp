import { CONNECTION_NAME } from '../upstream/connection-model.js';

/**
 * Console links that fill a form (ADR 0088): the only pages and query values a sign-in carries back.
 * None of these values grants anything: no trust flag, write right or pre-approval has a parameter,
 * and the person still presses the button.
 */
export const ADD_SERVER_PATH = '/console/connections/new';
export const ADD_DATABASE_PATH = '/console/databases/new';
export const ADD_SSH_PATH = '/console/ssh';
export const DATABASE_ENGINES = ['postgres', 'supabase', 'mysql', 'mongodb', 'd1', 'sqlite'] as const;
/** Longest server URL a link carries, so that the whole link fits the sealed sign-in cookie. */
export const MAX_PREFILL_URL = 512;

/** An absolute http(s) URL with no user name, password or fragment. It fills a form; it is never followed. */
function isFormUrl(value: string): boolean {
  if (value.length > MAX_PREFILL_URL) return false;
  const url = URL.parse(value);
  return (
    !!url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash
  );
}

const isName = (value: string): boolean => CONNECTION_NAME.test(value);
const isEngine = (value: string): boolean => (DATABASE_ENGINES as readonly string[]).includes(value);

const PARAMETERS = new Map<string, Readonly<Record<string, (value: string) => boolean>>>([
  [ADD_SERVER_PATH, { url: isFormUrl, name: isName }],
  [ADD_DATABASE_PATH, { engine: isEngine, name: isName }],
  [ADD_SSH_PATH, { name: isName }],
]);

/**
 * `path` with the part of `query` its page may be filled with, written again from the accepted values
 * so nothing is passed through as sent; anything else, or a repeated parameter, is dropped. Null when
 * the page takes no parameters at all.
 */
export function prefillPath(path: string, query: string): string | null {
  const allowed = PARAMETERS.get(path);
  if (!allowed) return null;
  const sent = new URLSearchParams(query);
  const kept = new URLSearchParams();
  for (const [name, accepts] of Object.entries(allowed)) {
    const [value, ...more] = sent.getAll(name);
    if (value !== undefined && more.length === 0 && accepts(value)) kept.set(name, value);
  }
  return kept.size > 0 ? `${path}?${kept}` : path;
}
