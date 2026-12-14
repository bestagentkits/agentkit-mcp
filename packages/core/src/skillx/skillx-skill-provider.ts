/**
 * A `SkillProvider` over configured SkillX packages. Each package resolves to one verified release;
 * its skill is served at `skill://<publisher>/<slug>/...` with the signed manifest's digests and sizes,
 * and every file byte served is checked against that manifest. Declared scripts and executable files
 * are never requested (source contract section 2), so they are not listed as resources.
 *
 * Entitlement is a gated seam: `token` on the client unlocks whatever SkillX entitles that one token
 * to, for every caller of this provider. Per-caller paid content needs a per-principal entitlement
 * decision (`isAllowed`) and must not share one entitled token across users until signed entitlement
 * leases exist; until then configure only content every caller of the instance may read.
 */
import { SKILL_LIMITS, skillEntry } from '@modelcontextprotocol/server/ext/skills';
import type { Principal } from '../auth/verifier.js';
import { mimeTypeFor, type SkillEntry, type SkillFileContent, type SkillProvider } from '../skills/skill-provider.js';
import type { SkillxClient } from './client.js';
import { DigestCache } from './digest-cache.js';
import { SkillxError } from './errors.js';
import { checkReservedAlias, splitIdentity } from './identity.js';
import { isReadable } from './manifest.js';
import type { TreeFile } from './skill-tree.js';
import type { VerifiedRelease } from './verify.js';

/** `@publisher/slug`, optionally `@<version>` and then `@sha256:<hex>`, or the same as an object. */
export type SkillxPackageRef = string | { identity: string; version?: string; digest?: string };

export interface SkillxSkillProviderOptions {
  client: SkillxClient;
  packages: readonly SkillxPackageRef[];
  /** How long a verified resolution is reused before re-resolving; defaults to the 60 s SkillX max-age. */
  refreshMs?: number;
  /** Bound of the verified-bytes cache; defaults to 64 MiB. */
  cacheMaxBytes?: number;
  /** Per-caller gate. Hidden packages are refused by get and read too. Defaults to allowing all. */
  isAllowed?: (principal: Principal | undefined, identity: string) => boolean | Promise<boolean>;
  /**
   * Longest a shared refresh is awaited before it is abandoned and a new one starts; defaults to 30 s.
   * A runtime may cancel a refresh's I/O when the request that started it ends (Cloudflare Workers),
   * leaving its promise pending forever, so later requests must never wait on it indefinitely.
   */
  refreshDeadlineMs?: number;
  /**
   * Receives each background refresh as it starts, so a runtime can keep it alive past the request
   * that started it (on Cloudflare Workers, `ctx.waitUntil`).
   */
  onRefresh?: (refresh: Promise<void>) => void;
  /** Called when a package cannot be served; the error message never carries a credential. */
  onError?: (identity: string, error: unknown) => void;
  now?: () => number;
}

interface PackageState {
  identity: string;
  release: VerifiedRelease;
  locked: boolean;
  entry: SkillEntry;
  files: Map<string, TreeFile>;
  loadedAt: number;
}

interface ParsedRef {
  identity: string;
  version?: string;
  digest?: string;
}

export function parsePackageRef(ref: SkillxPackageRef): ParsedRef {
  if (typeof ref !== 'string') return { ...ref };
  const match = /^(@[^@/]+\/[^@/]+)(?:@([^@]+?))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(ref);
  if (!match?.[1])
    throw new SkillxError('identity.invalid', `${JSON.stringify(ref)} is not @publisher/slug[@version[@sha256:...]]`);
  const parsed: ParsedRef = { identity: match[1] };
  if (match[2]?.startsWith('sha256:'))
    throw new SkillxError('source.unsupported', `${ref}: a digest needs its version`);
  if (match[2]) parsed.version = match[2];
  if (match[3]) parsed.digest = match[3];
  return parsed;
}

/** A verified release as a servable skill: its entry (signed digests and sizes) and files by URI. */
export interface ReleaseSkill {
  entry: SkillEntry;
  files: Map<string, TreeFile>;
}

/**
 * Turn one verified release into a skill entry served at `skill://<publisher>/<slug>/...`. Only
 * readable files are listed (never declared scripts or executables); SKILL.md is read through
 * `readSkillMd` (checked against the manifest by the caller) and validated by the Skills extension,
 * while every other file keeps the signed manifest's digest and size and is fetched on read only.
 */
export async function buildReleaseSkill(
  release: VerifiedRelease,
  readFile: (file: TreeFile) => Promise<Uint8Array>,
): Promise<ReleaseSkill> {
  const readable = release.files.filter((f) => isReadable(release, f));
  const skillMd = readable.find((f) => f.path === 'SKILL.md');
  if (!skillMd) throw new SkillxError('source.unsupported', `${release.identity} has no readable SKILL.md`);
  const total = readable.reduce((n, f) => n + f.size, 0);
  if (readable.length > SKILL_LIMITS.files || total > SKILL_LIMITS.bytes) {
    throw new SkillxError('source.unsupported', `${release.identity} exceeds the Skills over MCP size limits`);
  }
  const skillBytes = await readFile(skillMd);
  const { publisher, slug } = splitIdentity(release.identity);
  // skillEntry validates SKILL.md and derives the URIs; the other files are placeholders whose digest
  // and size are replaced below by the signed manifest values, so their bytes are fetched on read only.
  const inputs: Record<string, Uint8Array> = {};
  for (const f of readable) inputs[f.path] = f === skillMd ? skillBytes : new Uint8Array(0);
  const entry = await skillEntry(`${publisher}/${slug}`, inputs).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'SkillCatalogError')
      throw new SkillxError('source.unsupported', 'The skill document does not meet MCP requirements');
    throw error;
  });
  const base = entry.uri.slice(0, -'SKILL.md'.length);
  const byPath = new Map(readable.map((f) => [f.path, f]));
  const files = new Map<string, TreeFile>();
  if (entry.resources === 'dynamic') throw new SkillxError('source.unsupported', 'unexpected dynamic resources');
  const resources = entry.resources.map((r) => {
    const path = r.uri.slice(base.length).split('/').map(decodeURIComponent).join('/');
    const file = byPath.get(path);
    if (!r.uri.startsWith(base) || !file) throw new SkillxError('source.untrusted', `unmapped resource ${r.uri}`);
    files.set(r.uri, file);
    // The SDK hashes the actual SKILL.md supplied by the caller. The personal
    // library may project a legacy name after verifying the signed original.
    if (file === skillMd) return r;
    return { ...r, digest: `sha256:${file.sha256}`, size: file.size };
  });
  return { entry: { ...entry, resources }, files };
}

export function createSkillxSkillProvider(options: SkillxSkillProviderOptions): SkillProvider {
  const { client } = options;
  const refs = options.packages.map(parsePackageRef);
  for (const ref of refs) {
    if (ref.digest && !ref.version)
      throw new SkillxError('source.unsupported', `${ref.identity}: a digest needs its version`);
  }
  const refreshMs = options.refreshMs ?? 60_000;
  const now = options.now ?? Date.now;
  const cache = new DigestCache(options.cacheMaxBytes ?? 64 * 1024 * 1024);
  const states = new Map<string, PackageState>();
  const refreshDeadlineMs = options.refreshDeadlineMs ?? 30_000;
  let inflight: { promise: Promise<void>; startedAt: number } | undefined;

  type Pinned = Pick<PackageState, 'identity' | 'release' | 'locked'>;

  async function readVerified(pinned: Pinned, file: TreeFile): Promise<Uint8Array> {
    const cached = cache.get(file.sha256);
    if (cached && cached.length === file.size) return cached;
    try {
      const { value } = await client.readFile(pinned.release, file.path, { locked: pinned.locked });
      cache.set(file.sha256, value);
      return value;
    } catch (err) {
      if (err instanceof SkillxError && err.code === 'source.revoked') states.delete(pinned.identity);
      throw err;
    }
  }

  async function resolve(ref: ParsedRef): Promise<PackageState> {
    checkReservedAlias(ref.identity);
    const version = ref.version ?? (await client.resolveLatestVersion(ref.identity));
    const locked = ref.digest !== undefined;
    const request = { identity: ref.identity, version, locked, ...(ref.digest ? { digest: ref.digest } : {}) };
    const { value: release } = await client.getManifest(request);
    const pinned: Pinned = { identity: ref.identity, release, locked };
    const skill = await buildReleaseSkill(release, (file) => readVerified(pinned, file));
    return { ...pinned, ...skill, loadedAt: now() };
  }

  /** When each package last failed, so an outage is retried once per `refreshMs`, not per request. */
  const failedAt = new Map<string, number>();

  /** Bumped by every refresh; an abandoned refresh that settles late must not overwrite a newer one. */
  let generation = 0;

  async function refresh(): Promise<void> {
    const mine = ++generation;
    const current = () => mine === generation;
    await Promise.all(
      refs.map(async (ref) => {
        const prior = states.get(ref.identity);
        if (prior && now() - prior.loadedAt < refreshMs) return;
        const failed = failedAt.get(ref.identity);
        if (failed !== undefined && now() - failed < refreshMs) return;
        try {
          const state = await resolve(ref);
          if (!current()) return;
          states.set(ref.identity, state);
          failedAt.delete(ref.identity);
        } catch (err) {
          if (!current()) return;
          failedAt.set(ref.identity, now());
          options.onError?.(ref.identity, err);
          // Only an offline source keeps the previously verified, exact pinned release (contract 10).
          if (!(err instanceof SkillxError && err.fallback)) states.delete(ref.identity);
        }
      }),
    );
  }

  async function ensureLoaded(): Promise<void> {
    if (!inflight || now() - inflight.startedAt >= refreshDeadlineMs) {
      const entry = {
        startedAt: now(),
        promise: refresh().finally(() => {
          if (inflight === entry) inflight = undefined;
        }),
      };
      inflight = entry;
      try {
        options.onRefresh?.(entry.promise);
      } catch {
        // Keeping the refresh alive is best effort; a failing hook must not fail the listing.
      }
    }
    const { promise, startedAt } = inflight;
    // Wait at most until this refresh's deadline, then serve what is already verified.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, startedAt + refreshDeadlineMs - now()));
    });
    try {
      await Promise.race([promise, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function allowed(principal: Principal | undefined, identity: string): Promise<boolean> {
    return options.isAllowed ? await options.isAllowed(principal, identity) : true;
  }

  async function visible(principal: Principal | undefined): Promise<PackageState[]> {
    await ensureLoaded();
    const out: PackageState[] = [];
    for (const state of states.values()) if (await allowed(principal, state.identity)) out.push(state);
    return out.sort((a, b) => (a.entry.uri < b.entry.uri ? -1 : a.entry.uri > b.entry.uri ? 1 : 0));
  }

  return {
    list: async (principal) => (await visible(principal)).map((s) => s.entry),
    get: async (uri, principal) => (await visible(principal)).find((s) => s.entry.uri === uri)?.entry,
    async read(uri, principal): Promise<SkillFileContent | undefined> {
      for (const state of await visible(principal)) {
        const file = state.files.get(uri);
        if (file) return { bytes: await readVerified(state, file), mimeType: mimeTypeFor(file.path) };
      }
      return undefined;
    },
  };
}
