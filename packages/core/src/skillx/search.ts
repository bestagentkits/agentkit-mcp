/**
 * Opt-in SkillX catalog discovery (`/api/search`, source contract section 16): anonymous, one
 * attempt, keyword queries only. The catalog returns listings and optional package names. Every
 * hit is untrusted data and never installable as-is; skill bodies, install commands and scripts in
 * the listing are never decoded.
 */
import { SkillxError } from './errors.js';
import type { HttpAnswer } from './http-transport.js';
import { checkPublisher, checkReservedAlias } from './identity.js';

export const SKILLX_SEARCH_LIMITS = { maxQueryBytes: 128, maxResults: 10, maxFieldBytes: 512 } as const;
const QUERY_PATTERN = /^[a-z0-9]+(?: [a-z0-9]+)*$/;
const LIST_CAP = 1 << 20;
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

export interface SkillxSearchHit {
  /** Set only when the listing carries a valid, non-reserved release identity. */
  identity?: string;
  listedVersion?: string;
  updatedAt?: string;
  slug: string;
  name: string;
  description: string;
  author: string;
  category: string;
  riskLabel: string;
  paid: boolean;
  untrusted: true;
  installable: false;
}

function field(value: unknown): string {
  if (typeof value !== 'string') return '';
  const clean = value.replace(UNSAFE_TEXT, '');
  const bytes = new TextEncoder().encode(clean);
  if (bytes.length <= SKILLX_SEARCH_LIMITS.maxFieldBytes) return clean;
  // Cut on bytes, then drop a trailing partial character.
  return new TextDecoder().decode(bytes.slice(0, SKILLX_SEARCH_LIMITS.maxFieldBytes)).replace(/�+$/, '');
}

function validIdentity(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    checkPublisher(value, 'skillx');
    return value;
  } catch {
    return undefined;
  }
}

function packageHints(values: unknown, limit: number): string[] {
  const packages = new Set<string>();
  if (Array.isArray(values)) {
    // Bound validation work even when a malformed index contains only invalid names.
    for (const value of values.slice(0, 100)) {
      const identity = validIdentity(value);
      if (!identity) continue;
      try {
        checkReservedAlias(identity);
        packages.add(identity);
      } catch {
        // Public skills cannot use kit aliases.
      }
      if (packages.size === limit) break;
    }
  }
  return [...packages];
}

export async function searchCatalog(
  get: (path: string, cap: number) => Promise<HttpAnswer>,
  query: string,
  limit: number,
  includeReleases: boolean,
): Promise<{ listings: SkillxSearchHit[]; packages: string[] }> {
  if (new TextEncoder().encode(query).length > SKILLX_SEARCH_LIMITS.maxQueryBytes || !QUERY_PATTERN.test(query)) {
    throw new SkillxError('source.untrusted', 'the search query must be lowercase keywords of at most 128 bytes');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > SKILLX_SEARCH_LIMITS.maxResults) {
    throw new SkillxError(
      'source.untrusted',
      `the search limit must be between 1 and ${SKILLX_SEARCH_LIMITS.maxResults}`,
    );
  }
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  if (includeReleases) params.set('include_releases', '1');
  const answer = await get(`/api/search?${params}`, LIST_CAP);
  let results: unknown;
  let releasePackages: unknown;
  try {
    ({ results, releasePackages } = JSON.parse(new TextDecoder().decode(answer.body)));
  } catch {
    results = undefined;
  }
  if (!Array.isArray(results)) throw new SkillxError('source.untrusted', 'the search answer is not a listing document');
  const listings = results
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .slice(0, limit)
    .map((r) => {
      const hit: SkillxSearchHit = {
        slug: field(r.slug),
        name: field(r.name),
        description: field(r.description),
        author: field(r.author),
        category: field(r.category),
        riskLabel: field(r.risk_label ?? r.riskLabel),
        paid: r.is_paid === true || r.isPaid === true,
        untrusted: true,
        installable: false,
      };
      const version = field(r.version);
      if (version) hit.listedVersion = version;
      const updated = field(r.updatedAt);
      if (updated && Number.isFinite(Date.parse(updated))) hit.updatedAt = updated;
      const identity = validIdentity(r.identity);
      if (identity) hit.identity = identity;
      return hit;
    });
  return { listings, packages: includeReleases ? packageHints(releasePackages, limit) : [] };
}
