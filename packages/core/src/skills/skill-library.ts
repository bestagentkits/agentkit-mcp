/**
 * Each owner's skill library: SkillX releases an owner installed, pinned to one verified release
 * each, served next to the built-in skills to that owner only. Installing, updating, rolling back and
 * removing are management changes (see the REST routes); reading is gated by `skills:read` like every
 * other skill. Verified manifests are kept in the database and verified bytes in the instance's
 * object storage when one is bound, so installed public skills keep serving while the registry is
 * unreachable. Paid kit content is not installed here: kit skills are synced per owner under
 * entitlement leases (see kit-skills.ts).
 */
import type { ArtifactStorage } from '../artifacts/storage.js';
import type { Principal } from '../auth/verifier.js';
import { SAVED_SKILL_PUBLISHER } from '../memory/skills.js';
import type { SkillxClient } from '../skillx/client.js';
import { DigestCache } from '../skillx/digest-cache.js';
import { SkillxError } from '../skillx/errors.js';
import { checkPublisher, checkReservedAlias, RESERVED_PUBLISHER } from '../skillx/identity.js';
import { isReadable } from '../skillx/manifest.js';
import { isValidVersion } from '../skillx/schema-fields.js';
import type { TreeFile } from '../skillx/skill-tree.js';
import { sha256Hex } from '../skillx/skill-tree.js';
import { buildReleaseSkill, type ReleaseSkill } from '../skillx/skillx-skill-provider.js';
import { type VerifiedRelease, verifyReleaseManifest } from '../skillx/verify.js';
import type { SqlDatabase } from '../store/sql.js';
import { libraryDocument } from './library-document.js';
import {
  countInstallations,
  deleteInstallation,
  findInstallation,
  type Installation,
  insertInstallation,
  LIBRARY_RETAINED_VERSIONS,
  listInstallations,
  MAX_LIBRARY_MANIFEST_BYTES,
  MAX_LIBRARY_PACKAGES,
  type Pin,
  readManifest,
  storeManifest,
  updateInstallation,
} from './library-store.js';
import { mimeTypeFor, type SkillFileContent, type SkillProvider } from './skill-provider.js';
import { UPLOADED_SKILL_PUBLISHER } from './uploaded-skills.js';

/** How long a verified release is served before SkillX is asked again whether it was revoked. */
export const LIBRARY_REVERIFY_MS = 60_000;
/** Longest one listing waits for releases it has not built yet; the rest are served on a later listing. */
export const LIBRARY_LIST_BUDGET_MS = 3_000;
/** Most releases one listing builds from scratch, so a cold library stays inside a Worker request's budget. */
export const LIBRARY_COLD_BUILDS_PER_LIST = 8;
/** Bound of the built-release cache, by the size of the manifests it holds. */
const BUILT_CACHE_BYTES = 16 * 1024 * 1024;
const SLOT_OVERHEAD_BYTES = 4096;

/** A refusal the management API and tools answer with a stable code and an actionable message. */
export class SkillLibraryError extends Error {
  override name = 'SkillLibraryError';
  constructor(
    readonly code:
      | 'invalid_request'
      | 'not_found'
      | 'conflict'
      | 'limit_reached'
      | 'entitlement_required'
      | 'registry_unavailable'
      | 'release_unusable',
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422 | 503,
  ) {
    super(message);
  }
}

export interface SkillLibraryOptions {
  db: SqlDatabase;
  client: SkillxClient;
  /** Durable store of verified file bytes; without one, bytes are re-read from SkillX after a restart. */
  storage?: ArtifactStorage;
  /** Bound of the in-memory verified-bytes cache; defaults to 32 MiB. */
  cacheMaxBytes?: number;
  now?: () => number;
  /**
   * Keeps work that outlives the request alive (Workers: `waitUntil`). Builds that miss a listing's
   * budget and background re-checks are handed to it so they settle instead of being cancelled.
   */
  background?: (work: Promise<unknown>) => void;
}

/** What an installed package looks like in the management API: no file contents, no manifest bytes. */
export interface InstallationView {
  identity: string;
  version: string;
  releaseDigest: string;
  enabled: boolean;
  previous: Pin[];
  revision: number;
  installedAt: number;
  updatedAt: number;
  /** The skill URI hosts read, `skill://<publisher>/<slug>/SKILL.md`. */
  uri: string;
  /** From the release's SKILL.md; absent while the release is not loaded yet. */
  description?: string;
  metadata?: Record<string, unknown>;
  fileCount?: number;
  size?: number;
  /** Files whose content SkillX never serves, so a download leaves them out. */
  scripts?: number;
}

/** What a loaded release says about itself, for the management views. */
export interface ReleaseInfo {
  description: string;
  metadata: Record<string, unknown>;
  fileCount: number;
  size: number;
  scripts: number;
}

export interface ReleaseFileInfo {
  path: string;
  size: number;
  mimeType: string;
  /** False for scripts and executables: SkillX releases never serve their content. */
  readable: boolean;
}

export interface InstallationDetail extends ReleaseInfo {
  channel: string;
  createdAt: string;
  sourceRepo: string | null;
  files: ReleaseFileInfo[];
}

export function installationView(installation: Installation): InstallationView {
  const [publisher, slug] = installation.identity.slice(1).split('/');
  return {
    identity: installation.identity,
    version: installation.version,
    releaseDigest: installation.releaseDigest,
    enabled: installation.enabled,
    previous: installation.previous,
    revision: installation.revision,
    installedAt: installation.installedAt,
    updatedAt: installation.updatedAt,
    uri: `skill://${publisher}/${slug}/SKILL.md`,
  };
}

/** The installation after a change, and whether anything changed (a retry changes nothing). */
export interface Change {
  installation: Installation;
  changed: boolean;
}

interface InstallConditions {
  createOnly?: boolean;
  expectedDigest?: string;
}

export interface SkillLibrary {
  /** The provider serving each owner's enabled installations. */
  provider: SkillProvider;
  list(owner: string): Promise<Installation[]>;
  /** Release information for as many of `installations` as can be loaded within one listing's budget. */
  describe(installations: readonly Installation[]): Promise<Map<string, ReleaseInfo>>;
  detail(owner: string, identity: string): Promise<InstallationDetail>;
  file(owner: string, identity: string, path: string): Promise<ReleaseFileInfo & { bytes: Uint8Array }>;
  /** The readable files of the pinned release, as paths inside a folder named after the skill. */
  archiveFiles(owner: string, identity: string): Promise<{ path: string; bytes: Uint8Array }[]>;
  get(owner: string, identity: string): Promise<Installation>;
  /** Install (or, when already installed at another release, move to) a release; idempotent per release. */
  install(owner: string, identity: string, version?: string, conditions?: InstallConditions): Promise<Change>;
  update(
    owner: string,
    identity: string,
    version?: string,
    expectedRevision?: number,
    expectedDigest?: string,
  ): Promise<Change>;
  rollback(owner: string, identity: string, expectedRevision?: number): Promise<Installation>;
  setEnabled(owner: string, identity: string, enabled: boolean, expectedRevision?: number): Promise<Change>;
  uninstall(owner: string, identity: string, expectedRevision?: number): Promise<Installation>;
}

/** Durable blob key for a verified file: namespaced so it can never equal an artifact's random key. */
async function blobKey(sha256: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(`agentkit-mcp/skill-file/${sha256}`));
}

function checkIdentity(identity: string): void {
  if (identity.startsWith(`@${RESERVED_PUBLISHER}/`)) {
    throw new SkillLibraryError(
      'entitlement_required',
      'AgentKit kit skills are not installed one by one: they are synced for each person who owns the kit (see /api/v1/skills/library/kits)',
      403,
    );
  }
  if (identity.startsWith(`@${SAVED_SKILL_PUBLISHER}/`)) {
    // `skill://saved/...` is where skills saved from chat are served.
    throw new SkillLibraryError('invalid_request', `The publisher name "${SAVED_SKILL_PUBLISHER}" is reserved`, 400);
  }
  if (identity.startsWith(`@${UPLOADED_SKILL_PUBLISHER}/`)) {
    // `skill://uploaded/...` is where the owner's own uploads are served.
    throw new SkillLibraryError('invalid_request', `The publisher name "${UPLOADED_SKILL_PUBLISHER}" is reserved`, 400);
  }
  try {
    checkPublisher(identity, 'skillx');
    checkReservedAlias(identity);
  } catch {
    throw new SkillLibraryError('invalid_request', 'Name the package as @publisher/slug', 400);
  }
}

/** The package a `skill://<publisher>/<slug>/...` URI belongs to, or undefined for another URI. */
function identityOfUri(uri: string): string | undefined {
  const match = /^skill:\/\/([^/]+)\/([^/]+)\//.exec(uri);
  if (!match?.[1] || !match[2]) return undefined;
  try {
    return `@${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`;
  } catch {
    return undefined;
  }
}

function registryFailure(error: unknown): SkillLibraryError {
  if (error instanceof SkillLibraryError) return error;
  if (error instanceof SkillxError) {
    if (error.code === 'source.not_found')
      return new SkillLibraryError('not_found', 'SkillX has no such package or version', 404);
    if (error.code === 'source.no_stable_release')
      return new SkillLibraryError('not_found', 'The package has no stable release; name an exact version', 404);
    if (error.code === 'source.unauthorized')
      return new SkillLibraryError(
        'entitlement_required',
        'This release needs an entitlement; paid content is not available through the library yet',
        403,
      );
    if (error.fallback)
      return new SkillLibraryError('registry_unavailable', 'SkillX is unreachable; try again in a few minutes', 503);
    return new SkillLibraryError(
      'release_unusable',
      `SkillX served a release this gateway cannot verify or serve (${error.code})`,
      422,
    );
  }
  return new SkillLibraryError('registry_unavailable', 'SkillX is unreachable; try again in a few minutes', 503);
}

const samePin = (a: Pin, b: Pin) => a.version === b.version && a.releaseDigest === b.releaseDigest;

function limitReached(): SkillLibraryError {
  return new SkillLibraryError(
    'limit_reached',
    `A library holds at most ${MAX_LIBRARY_PACKAGES} packages; remove one first`,
    409,
  );
}

interface Built {
  release: VerifiedRelease;
  skill: ReleaseSkill;
}

interface CacheSlot {
  promise: Promise<Built>;
  /** When the release was last verified against SkillX (or found unreachable). */
  at: number;
  bytes: number;
  /** Set when building failed; the failure is remembered until {@link LIBRARY_REVERIFY_MS} passes. */
  failed: boolean;
  /** Set once the build succeeded, so a re-check can keep serving it while it runs. */
  ok: boolean;
  /** Set while a background re-check of this build runs. */
  rechecking: boolean;
}

export function createSkillLibrary(options: SkillLibraryOptions): SkillLibrary {
  const { db, client, storage } = options;
  const now = options.now ?? Date.now;
  const cache = new DigestCache(options.cacheMaxBytes ?? 32 * 1024 * 1024);
  /** Built releases by package, version and digest: the digest alone covers only the file list. */
  const slots = new Map<string, CacheSlot>();
  let slotBytes = 0;
  const slotKey = (identity: string, pin: Pin) => `${identity}@${pin.version}@${pin.releaseDigest}`;

  async function readVerified(release: VerifiedRelease, file: TreeFile): Promise<Uint8Array> {
    const cached = cache.get(file.sha256);
    if (cached && cached.length === file.size) return cached;
    const key = storage ? await blobKey(file.sha256) : undefined;
    if (storage && key) {
      const stored = await storage.read(key).catch(() => null);
      if (stored && stored.length === file.size && (await sha256Hex(stored)) === file.sha256) {
        cache.set(file.sha256, stored);
        return stored;
      }
    }
    const { value } = await client.readFile(release, file.path, { locked: true });
    cache.set(file.sha256, value);
    if (storage && key) await storage.put(key, value, await sha256Hex(value)).catch(() => undefined);
    return value;
  }

  async function keepManifest(release: VerifiedRelease): Promise<void> {
    if (release.document.length > MAX_LIBRARY_MANIFEST_BYTES) {
      throw new SkillLibraryError('release_unusable', 'The release manifest is larger than the library keeps', 422);
    }
    await storeManifest(
      db,
      {
        identity: release.identity,
        version: release.version,
        releaseDigest: release.releaseDigest,
        document: new TextDecoder().decode(release.document),
      },
      now(),
    );
  }

  /**
   * The verified release behind a pin. SkillX is asked first, which also learns revoked keys and
   * refuses a quarantined release; the stored manifest (re-verified against the current trust set,
   * and matched to the package, version and digest) is used only while SkillX is unreachable.
   */
  async function pinnedRelease(identity: string, pin: Pin): Promise<VerifiedRelease> {
    try {
      const request = { identity, version: pin.version, digest: pin.releaseDigest, locked: true, byPackage: true };
      return (await client.getManifest(request)).value;
    } catch (error) {
      if (!(error instanceof SkillxError && error.fallback)) throw error;
      const document = await readManifest(db, identity, pin);
      if (document === null) throw error;
      const release = await verifyReleaseManifest(new TextEncoder().encode(document), client.trust());
      if (release.identity !== identity || !samePin(release, pin)) throw error;
      return release;
    }
  }

  function evict(key: string): void {
    const slot = slots.get(key);
    if (!slot) return;
    slots.delete(key);
    slotBytes -= slot.bytes;
  }

  function resize(key: string, slot: CacheSlot, bytes: number): void {
    if (slots.get(key) !== slot) return;
    slotBytes += bytes - slot.bytes;
    slot.bytes = bytes;
    while (slotBytes > BUILT_CACHE_BYTES && slots.size > 1) {
      const oldest = slots.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      evict(oldest);
    }
  }

  /** Hand work to the host's keep-alive; a host that can no longer hold it never fails the request. */
  function keepAlive(work: Promise<unknown>): void {
    try {
      options.background?.(work);
    } catch {
      // The request already ended; the work still runs while the isolate lives.
    }
  }

  /** A refusal that means the release must stop serving, as opposed to SkillX being unreachable or slow. */
  function revokes(error: unknown): boolean {
    if (error instanceof SkillLibraryError) return true;
    if (!(error instanceof SkillxError)) return false;
    return (
      ['source.revoked', 'source.untrusted', 'source.not_found', 'source.unsupported'].includes(error.code) ||
      error.code.startsWith('identity.') ||
      error.code.startsWith('tree.')
    );
  }

  function startBuild(identity: string, pin: Pin): CacheSlot {
    const slot: CacheSlot = {
      at: now(),
      bytes: SLOT_OVERHEAD_BYTES,
      failed: false,
      ok: false,
      rechecking: false,
      promise: (async () => {
        const release = await pinnedRelease(identity, pin);
        return {
          release,
          skill: await buildReleaseSkill(release, async (file) =>
            libraryDocument(release, await readVerified(release, file)),
          ),
        };
      })(),
    };
    const settled = slot.promise.then(
      ({ release }) => {
        slot.ok = true;
        const key = slotKey(identity, pin);
        resize(key, slot, release.document.length * 3 + SLOT_OVERHEAD_BYTES);
      },
      () => {
        slot.failed = true;
      },
    );
    keepAlive(settled);
    return slot;
  }

  function install(key: string, slot: CacheSlot): void {
    evict(key);
    slots.set(key, slot);
    slotBytes += slot.bytes;
  }

  /**
   * Re-check a served build in the background and keep serving it meanwhile. The new build replaces
   * it once verified; a refusal (quarantine, revoked key, mismatched manifest) drops it; SkillX being
   * unreachable or slow keeps it, so an outage never hides an installed skill.
   */
  function recheck(identity: string, pin: Pin, key: string, existing: CacheSlot): void {
    if (existing.rechecking) return;
    existing.rechecking = true;
    const next = startBuild(identity, pin);
    const done = next.promise.then(
      () => {
        if (slots.get(key) === existing) install(key, next);
      },
      (error: unknown) => {
        if (slots.get(key) !== existing) return;
        if (revokes(error)) evict(key);
        else {
          existing.at = now();
          existing.rechecking = false;
        }
      },
    );
    keepAlive(done);
  }

  /**
   * Build (or reuse) a release. A build older than {@link LIBRARY_REVERIFY_MS} is verified again in the
   * background, so a revoked or quarantined release stops serving once that re-check answers;
   * `fresh` always builds again and waits for it.
   */
  function built(identity: string, pin: Pin, fresh = false): Promise<Built> {
    const key = slotKey(identity, pin);
    const existing = slots.get(key);
    if (existing && !fresh) {
      if (now() - existing.at < LIBRARY_REVERIFY_MS) return existing.promise;
      if (existing.ok) {
        recheck(identity, pin, key, existing);
        return existing.promise;
      }
    }
    const slot = startBuild(identity, pin);
    install(key, slot);
    return slot.promise;
  }

  /** Resolve, verify and keep a release, refusing what the library cannot serve. */
  async function fetchRelease(
    identity: string,
    version: string | undefined,
    expectedDigest?: string,
  ): Promise<VerifiedRelease> {
    if (version !== undefined && !isValidVersion(version))
      throw new SkillLibraryError('invalid_request', 'The version must be an exact SemVer version', 400);
    let release: VerifiedRelease;
    try {
      const resolved = version ?? (await client.resolveLatestVersion(identity));
      release = (await client.getManifest({ identity, version: resolved })).value;
    } catch (error) {
      throw registryFailure(error);
    }
    if (release.provider === 'kit') {
      throw new SkillLibraryError(
        'entitlement_required',
        'AgentKit kit releases are not installed one by one: they are synced for each person who owns the kit (see /api/v1/skills/library/kits)',
        403,
      );
    }
    if (expectedDigest !== undefined && release.releaseDigest !== expectedDigest) {
      throw new SkillLibraryError(
        'conflict',
        'The release changed since review. Refresh and review the new digest.',
        409,
      );
    }
    await keepManifest(release);
    try {
      // Building reads and verifies SKILL.md, so an unservable release is refused before it is pinned.
      await built(identity, release, true);
    } catch (error) {
      throw registryFailure(error);
    }
    return release;
  }

  async function current(owner: string, identity: string, expectedRevision?: number): Promise<Installation> {
    checkIdentity(identity);
    const installation = await findInstallation(db, owner, identity);
    if (!installation) throw new SkillLibraryError('not_found', `${identity} is not installed`, 404);
    if (expectedRevision !== undefined && installation.revision !== expectedRevision) {
      throw new SkillLibraryError('conflict', `${identity} changed; read it again and retry`, 409);
    }
    return installation;
  }

  async function applied(owner: string, identity: string, ok: boolean): Promise<Installation> {
    if (!ok)
      throw new SkillLibraryError(
        'conflict',
        `${identity} changed while this request ran; read it again and retry`,
        409,
      );
    return current(owner, identity);
  }

  async function moveTo(owner: string, installation: Installation, release: VerifiedRelease): Promise<Change> {
    if (samePin(installation, release)) return { installation, changed: false };
    const previous = [
      { version: installation.version, releaseDigest: installation.releaseDigest },
      ...installation.previous.filter((p) => !samePin(p, release)),
    ].slice(0, LIBRARY_RETAINED_VERSIONS);
    const pin = { version: release.version, releaseDigest: release.releaseDigest };
    const ok = await updateInstallation(db, owner, installation, { pin, previous }, now());
    return { installation: await applied(owner, installation.identity, ok), changed: true };
  }

  /**
   * The releases behind `installations` that can be had now. Warm releases are served at once; at
   * most {@link LIBRARY_COLD_BUILDS_PER_LIST} cold ones are built per listing, within
   * {@link LIBRARY_LIST_BUDGET_MS}, and the rest keep building for a later listing. A release that
   * failed is skipped until it is due again, so one owner's slow or broken library never stalls the
   * listing that every owner's skill sources share.
   */
  async function loaded(installations: readonly Installation[]): Promise<Map<string, Built>> {
    const pending: Promise<[string, Built] | undefined>[] = [];
    let cold = 0;
    for (const installation of installations) {
      const slot = slots.get(slotKey(installation.identity, installation));
      if (slot?.failed && now() - slot.at < LIBRARY_REVERIFY_MS) continue;
      if (!slot) {
        if (cold >= LIBRARY_COLD_BUILDS_PER_LIST) continue;
        cold++;
      }
      pending.push(
        built(installation.identity, installation).then(
          (b): [string, Built] => [installation.identity, b],
          () => undefined,
        ),
      );
    }
    if (pending.length === 0) return new Map();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), LIBRARY_LIST_BUDGET_MS);
    });
    try {
      const results = await Promise.all(pending.map((p) => Promise.race([p, deadline])));
      return new Map(results.filter((r): r is [string, Built] => r !== undefined));
    } finally {
      clearTimeout(timer);
    }
  }

  /** The owner's enabled skills that can be served now. */
  async function servable(principal: Principal): Promise<Built[]> {
    return [...(await loaded(await listInstallations(db, principal.subject, { enabledOnly: true }))).values()];
  }

  function infoOf({ release, skill }: Built): ReleaseInfo {
    const { description, ...rest } = skill.entry.frontmatter as Record<string, unknown>;
    return {
      description: typeof description === 'string' ? description : '',
      metadata: rest,
      fileCount: release.files.length,
      size: release.files.reduce((n, f) => n + f.size, 0),
      scripts: release.files.filter((f) => !isReadable(release, f)).length,
    };
  }

  const fileInfo = (release: VerifiedRelease, file: TreeFile): ReleaseFileInfo => ({
    path: file.path,
    size: file.size,
    mimeType: mimeTypeFor(file.path),
    readable: isReadable(release, file),
  });

  /** The pinned release of an installed package, waited for. */
  async function pinned(owner: string, identity: string): Promise<Built> {
    const installation = await current(owner, identity);
    try {
      return await built(identity, installation);
    } catch (error) {
      throw registryFailure(error);
    }
  }

  async function contentOf(release: VerifiedRelease, file: TreeFile): Promise<Uint8Array> {
    let source: Uint8Array;
    try {
      source = await readVerified(release, file);
    } catch (error) {
      throw registryFailure(error);
    }
    return file.path === 'SKILL.md' ? libraryDocument(release, source) : source;
  }

  /** The caller's enabled installation a skill URI belongs to, built; one D1 query, never a listing. */
  async function owning(uri: string, principal: Principal | undefined): Promise<Built | undefined> {
    const identity = principal ? identityOfUri(uri) : undefined;
    if (!principal || !identity) return undefined;
    const installation = await findInstallation(db, principal.subject, identity);
    if (!installation?.enabled) return undefined;
    return built(identity, installation).catch(() => undefined);
  }

  const provider: SkillProvider = {
    async list(principal) {
      return principal ? (await servable(principal)).map((b) => b.skill.entry) : [];
    },
    async get(uri, principal) {
      const state = await owning(uri, principal);
      return state?.skill.entry.uri === uri ? state.skill.entry : undefined;
    },
    async read(uri, principal): Promise<SkillFileContent | undefined> {
      const state = await owning(uri, principal);
      const file = state?.skill.files.get(uri);
      if (!state || !file) return undefined;
      const source = await readVerified(state.release, file);
      return {
        bytes: file.path === 'SKILL.md' ? libraryDocument(state.release, source) : source,
        mimeType: mimeTypeFor(file.path),
      };
    },
  };

  return {
    provider,
    list: (owner) => listInstallations(db, owner),
    async describe(installations) {
      return new Map([...(await loaded(installations))].map(([identity, b]) => [identity, infoOf(b)]));
    },
    async detail(owner, identity) {
      const state = await pinned(owner, identity);
      const { release } = state;
      return {
        ...infoOf(state),
        channel: release.channel,
        createdAt: release.createdAt,
        sourceRepo: release.sourceProvenance?.repo ?? null,
        files: release.files.map((file) => fileInfo(release, file)),
      };
    },
    async file(owner, identity, path) {
      const { release } = await pinned(owner, identity);
      const file = release.files.find((f) => f.path === path);
      if (!file) throw new SkillLibraryError('not_found', 'The skill has no such file', 404);
      const info = fileInfo(release, file);
      if (!info.readable) {
        throw new SkillLibraryError('release_unusable', 'Scripts of SkillX releases are not served for reading', 422);
      }
      return { ...info, bytes: await contentOf(release, file) };
    },
    async archiveFiles(owner, identity) {
      const { release } = await pinned(owner, identity);
      const slug = identity.split('/')[1] ?? 'skill';
      const files: { path: string; bytes: Uint8Array }[] = [];
      for (const file of release.files) {
        if (isReadable(release, file))
          files.push({ path: `${slug}/${file.path}`, bytes: await contentOf(release, file) });
      }
      return files;
    },
    get: (owner, identity) => current(owner, identity),
    async install(owner, identity, version, conditions = {}) {
      checkIdentity(identity);
      const existing = await findInstallation(db, owner, identity);
      if (existing && conditions.createOnly) {
        throw new SkillLibraryError(
          'conflict',
          `${identity} is already installed. Refresh and review it before updating.`,
          409,
        );
      }
      if (!existing && (await countInstallations(db, owner)) >= MAX_LIBRARY_PACKAGES) throw limitReached();
      const release = await fetchRelease(identity, version, conditions.expectedDigest);
      if (existing) return moveTo(owner, existing, release);
      const pin = { version: release.version, releaseDigest: release.releaseDigest };
      if (!(await insertInstallation(db, owner, identity, pin, now()))) {
        // Either a concurrent install of this package won, or concurrent installs filled the library.
        const raced = await findInstallation(db, owner, identity);
        if (!raced) throw limitReached();
        if (!conditions.createOnly && samePin(raced, pin)) return { installation: raced, changed: false };
        throw new SkillLibraryError('conflict', `${identity} was installed by another request; read it again`, 409);
      }
      return { installation: await current(owner, identity), changed: true };
    },
    async update(owner, identity, version, expectedRevision, expectedDigest) {
      const installation = await current(owner, identity, expectedRevision);
      return moveTo(owner, installation, await fetchRelease(identity, version, expectedDigest));
    },
    async rollback(owner, identity, expectedRevision) {
      const installation = await current(owner, identity, expectedRevision);
      const [target, ...rest] = installation.previous;
      if (!target) throw new SkillLibraryError('conflict', `${identity} has no earlier version to roll back to`, 409);
      try {
        await built(identity, target, true);
      } catch (error) {
        throw registryFailure(error);
      }
      const previous = [{ version: installation.version, releaseDigest: installation.releaseDigest }, ...rest];
      const ok = await updateInstallation(db, owner, installation, { pin: target, previous }, now());
      return applied(owner, identity, ok);
    },
    async setEnabled(owner, identity, enabled, expectedRevision) {
      const installation = await current(owner, identity, expectedRevision);
      if (installation.enabled === enabled) return { installation, changed: false };
      const ok = await updateInstallation(db, owner, installation, { enabled }, now());
      return { installation: await applied(owner, identity, ok), changed: true };
    },
    async uninstall(owner, identity, expectedRevision) {
      const installation = await current(owner, identity, expectedRevision);
      if (!(await deleteInstallation(db, owner, installation))) {
        throw new SkillLibraryError(
          'conflict',
          `${identity} changed while this request ran; read it again and retry`,
          409,
        );
      }
      return installation;
    },
  };
}
