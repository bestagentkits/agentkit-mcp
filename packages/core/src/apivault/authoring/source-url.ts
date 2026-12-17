import { looksLikeCredential } from '../literal-secrets.js';

/**
 * The `sourceUrl` of a draft (ADR 0037) is provenance only: the page the agent read, never fetched.
 * It is stored, listed and shown on the draft-test approval page, so it keeps no secret. A query,
 * fragment and userinfo are always dropped; the path is kept only when no segment of it looks like
 * a credential, and otherwise only the origin is kept and the draft reports the removal. Secrets in
 * a path are common: Telegram `bot<id>:<token>`, Slack and Discord webhook paths, tokenized or
 * pre-signed links to raw documents.
 */

const MAX_SOURCE_URL = 2048;

/** Paths that are themselves a credential, whatever their segments look like. */
const SECRET_PATHS: readonly { host: RegExp; path: RegExp }[] = [
  { host: /^hooks\.slack\.com$/i, path: /^\/(services|workflows|triggers)\//i },
  { host: /^(discord(app)?\.com|[a-z]+\.discord\.com)$/i, path: /^\/api\/(v\d+\/)?webhooks\//i },
  { host: /^api\.telegram\.org$/i, path: /^\/(file\/)?bot/i },
];

/** A run of letters and digits as long as this, mixing both, reads as a random token. */
const MIXED_RUN = 16;
/** A run of letters and digits as long as this reads as a random token even without a digit. */
const LONG_RUN = 32;

/** The page as an absolute http(s) URL, or null when none was given. Throws on anything else. */
export function parseSourceUrl(raw: string | undefined): URL | null {
  if (raw === undefined || raw.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('not a URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('not http(s)');
  return url;
}

/**
 * The provenance to store for `url`: origin and path, or the origin alone (`removed`) when the path
 * holds a credential-looking segment or one of the source's own secrets.
 */
export function sourceProvenance(url: URL, secrets: readonly string[]): { text: string; removed: boolean } {
  const secretPath = SECRET_PATHS.some((rule) => rule.host.test(url.hostname) && rule.path.test(url.pathname));
  if (secretPath || url.pathname.split('/').some((segment) => secretSegment(segment, secrets))) {
    return { text: url.origin, removed: true };
  }
  const text = `${url.origin}${url.pathname}`;
  return text.length > MAX_SOURCE_URL ? { text: url.origin, removed: false } : { text, removed: false };
}

function secretSegment(raw: string, secrets: readonly string[]): boolean {
  if (raw === '') return false;
  let segment = raw;
  try {
    segment = decodeURIComponent(raw);
  } catch {
    // Kept as written: an undecodable segment is still checked.
  }
  if (looksLikeCredential(segment) || looksLikeCredential(raw)) return true;
  if (secrets.some((secret) => secret.length >= 6 && segment.includes(secret))) return true;
  // `<id>:<token>`, as in a Telegram bot path.
  if (/:[A-Za-z0-9_-]{8,}/.test(segment)) return true;
  for (const run of segment.match(/[A-Za-z0-9]+/g) ?? []) {
    if (run.length >= LONG_RUN) return true;
    if (run.length >= MIXED_RUN && /\d/.test(run) && /[A-Za-z]/.test(run)) return true;
  }
  return false;
}
