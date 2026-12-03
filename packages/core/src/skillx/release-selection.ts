/** Version selection over the advisory release list, and the unsigned `X-SkillX-*` header checks. */
import { SkillxError } from './errors.js';
import { isValidVersion, LABEL_PATTERN } from './schema-fields.js';
import type { VerifiedRelease } from './verify.js';

export interface SkillxReleaseListEntry {
  version: string;
  channel: string;
  state: string;
}

/** Decode the advisory release list body; only `version`, `channel` and `state` are kept. */
export function parseReleaseList(body: Uint8Array, identity: string): SkillxReleaseListEntry[] {
  let releases: unknown;
  try {
    releases = (JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as { releases?: unknown })?.releases;
  } catch {
    releases = undefined;
  }
  if (!Array.isArray(releases))
    throw new SkillxError('source.untrusted', `the release list of ${identity} is malformed`);
  return releases
    .filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object')
    .map((e) => ({ version: String(e.version ?? ''), channel: String(e.channel ?? ''), state: String(e.state ?? '') }));
}

/** Compare two valid SemVer versions (prerelease precedence per SemVer 2.0.0). */
export function compareSemver(a: string, b: string): number {
  const [aCore = '', aPre] = splitPre(a);
  const [bCore = '', bPre] = splitPre(b);
  const ac = aCore.split('.').map(BigInt);
  const bc = bCore.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) {
    const x = ac[i] ?? 0n;
    const y = bc[i] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (aPre === undefined || bPre === undefined) return aPre === bPre ? 0 : aPre === undefined ? 1 : -1;
  const ap = aPre.split('.');
  const bp = bPre.split('.');
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const x = ap[i];
    const y = bp[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function splitPre(v: string): [string, string | undefined] {
  const dash = v.indexOf('-');
  return dash < 0 ? [v, undefined] : [v.slice(0, dash), v.slice(dash + 1)];
}

/**
 * The highest SemVer version among published, stable, non-prerelease entries, whatever the list
 * order. Otherwise `source.no_stable_release` naming the highest published version per channel, or
 * `source.not_found` when nothing is published. Unsafe channel labels and versions are never echoed.
 */
export function pickLatestStable(identity: string, entries: readonly SkillxReleaseListEntry[]): string {
  let best: string | undefined;
  const latest = new Map<string, string>();
  let published = false;
  for (const e of entries) {
    if (e.state !== 'published') continue;
    published = true;
    if (!isValidVersion(e.version)) continue;
    if (e.channel === 'stable' && !e.version.includes('-') && (!best || compareSemver(e.version, best) > 0)) {
      best = e.version;
    }
    const cur = latest.get(e.channel);
    if (LABEL_PATTERN.test(e.channel) && (!cur || compareSemver(e.version, cur) > 0)) latest.set(e.channel, e.version);
  }
  if (best) return best;
  if (!published) throw new SkillxError('source.not_found', `${identity} has no published release`);
  if (latest.size === 0) {
    throw new SkillxError('source.no_stable_release', `${identity} has no published stable release; name a version`);
  }
  const offers = [...latest].sort(([a], [b]) => (a < b ? -1 : 1));
  const pick = offers.map(([, v]) => v).reduce((a, b) => (compareSemver(b, a) > 0 ? b : a));
  throw new SkillxError(
    'source.no_stable_release',
    `${identity} has no published stable release; latest per channel: ${offers.map(([c, v]) => `${c} ${v}`).join(', ')}; name a version, for example ${identity}@${pick}`,
  );
}

const MATCHED_HEADERS: [string, (r: VerifiedRelease) => string][] = [
  ['x-skillx-artifact-digest', (r) => r.artifactDigest],
  ['x-skillx-identity', (r) => r.identity],
  ['x-skillx-release-digest', (r) => r.releaseDigest],
  ['x-skillx-version', (r) => r.version],
];

/**
 * Unsigned headers may only add a refusal or a warning. A disagreeing or repeated named header is
 * `source.untrusted`; `quarantined` is `source.revoked`; `yanked` is `source.revoked` unless the read
 * is locked, where it returns `'yanked'` as a warning.
 */
export function checkReleaseHeaders(headers: Headers, release: VerifiedRelease, locked: boolean): 'yanked' | undefined {
  for (const [name, expected] of MATCHED_HEADERS) {
    const value = headers.get(name);
    if (value !== null && value !== expected(release)) {
      throw new SkillxError('source.untrusted', `header ${name} disagrees with the verified manifest`);
    }
  }
  const state = headers.get('x-skillx-release-state');
  if (state === null || state === 'published') return undefined;
  if (state.includes(',')) throw new SkillxError('source.untrusted', 'header x-skillx-release-state is repeated');
  if (state === 'yanked') {
    if (locked) return 'yanked';
    throw new SkillxError('source.revoked', `${release.identity}@${release.version} is yanked; only a lock may use it`);
  }
  if (state === 'quarantined')
    throw new SkillxError('source.revoked', `${release.identity}@${release.version} is quarantined`);
  throw new SkillxError('source.untrusted', 'header x-skillx-release-state names an unknown state');
}
