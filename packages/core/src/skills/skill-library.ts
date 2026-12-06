/**
 * Each owner's skill library: SkillX releases an owner installed, pinned to one verified release
 * digest each, served next to the built-in skills to that owner only. Installing, updating, rolling
 * back and removing are management changes (see the REST routes); reading is gated by `skills:read`
 * like every other skill. Verified manifests are kept in the database and verified bytes in the
 * instance's object storage when one is bound, so installed public skills keep serving while the
 * registry is unreachable. Paid kit content is refused until per-caller entitlement leases gate it.
 */
import type { ArtifactStorage } from '../artifacts/storage.js';
import type { Principal } from '../auth/verifier.js';
import type { SkillxClient } from '../skillx/client.js';
import { DigestCache } from '../skillx/digest-cache.js';
import { SkillxError } from '../skillx/errors.js';
import { checkPublisher, checkReservedAlias } from '../skillx/identity.js';
import { isValidVersion } from '../skillx/schema-fields.js';
import type { TreeFile } from '../skillx/skill-tree.js';
import { sha256Hex } from '../skillx/skill-tree.js';
import { buildReleaseSkill, type ReleaseSkill } from '../skillx/skillx-skill-provider.js';
import { type VerifiedRelease, verifyReleaseManifest } from '../skillx/verify.js';
import type { SqlDatabase } from '../store/sql.js';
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
import { mimeTypeFor, type SkillEntry, type SkillFileContent, type SkillProvider } from './skill-provider.js';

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

/** Durable blob key for a verified file: namespaced so it can never equal an artifact's random key. */
async function blobKey(sha256: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(`agentkit-mcp/skill-file/${sha256}`));
}

function checkIdentity(identity: string): void {
  try {
    checkPublisher(identity, 'skillx');
    checkReservedAlias(identity);
  } catch {
    throw new SkillLibraryError('invalid_request', 'Name the package as @publisher/slug', 400);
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

export interface SkillLibrary {
  /** The provider serving each owner's enabled installations. */
  provider: SkillProvider;
  list(owner: string): Promise<Installation[]>;
  get(owner: string, identity: string): Promise<Installation>;
  /** Install (or, when already installed at another release, update to) a release; idempotent per release. */
  install(owner: string, identity: string, version?: string): Promise<{ installation: Installation; changed: boolean }>;
  update(owner: string, identity: string, version?: string, expectedRevision?: number): Promise<Installation>;
  rollback(owner: string, identity: string, expectedRevision?: number): Promise<Installation>;
  setEnabled(owner: string, identity: string, enabled: boolean, expectedRevision?: number): Promise<Installation>;
  uninstall(owner: string, identity: string, expectedRevision?: number): Promise<Installation>;
}

export function createSkillLibrary(options: SkillLibraryOptions): SkillLibrary {
  const { db, client, storage } = options;
  const now = options.now ?? Date.now;
  const cache = new DigestCache(options.cacheMaxBytes ?? 32 * 1024 * 1024);
  /** Built skills by release digest; releases are immutable, so an entry never goes stale. */
  const skills = new Map<string, Promise<{ release: VerifiedRelease; skill: ReleaseSkill }>>();
  const MAX_BUILT = 256;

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

  /** The verified release behind a pin, from the stored manifest (re-verified against current trust). */
  async function pinnedRelease(identity: string, pin: Pin): Promise<VerifiedRelease> {
    const document = await readManifest(db, pin.releaseDigest);
    if (document !== null) {
      const release = await verifyReleaseManifest(new TextEncoder().encode(document), client.trust());
      if (release.identity === identity && release.version === pin.version) return release;
    }
    const { value } = await client.getManifest({
      identity,
      version: pin.version,
      digest: pin.releaseDigest,
      locked: true,
    });
    await keepManifest(value);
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

  function built(identity: string, pin: Pin): Promise<{ release: VerifiedRelease; skill: ReleaseSkill }> {
    let entry = skills.get(pin.releaseDigest);
    if (!entry) {
      entry = (async () => {
        const release = await pinnedRelease(identity, pin);
        return { release, skill: await buildReleaseSkill(release, (file) => readVerified(release, file)) };
      })();
      entry.catch(() => skills.delete(pin.releaseDigest));
      if (skills.size >= MAX_BUILT) {
        const oldest = skills.keys().next().value;
        if (oldest !== undefined) skills.delete(oldest);
      }
      skills.set(pin.releaseDigest, entry);
    }
    return entry;
  }

  /** Resolve, verify and keep a release, refusing what the library cannot serve. */
  async function fetchRelease(identity: string, version: string | undefined): Promise<VerifiedRelease> {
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
        'AgentKit kit releases need a per-caller entitlement lease, which the library does not support yet',
        403,
      );
    }
    await keepManifest(release);
    try {
      // Building reads and verifies SKILL.md, so an unservable release is refused before it is pinned.
      await built(identity, { version: release.version, releaseDigest: release.releaseDigest });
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

  async function moveTo(owner: string, installation: Installation, release: VerifiedRelease): Promise<Installation> {
    if (installation.releaseDigest === release.releaseDigest) return installation;
    const previous = [
      { version: installation.version, releaseDigest: installation.releaseDigest },
      ...installation.previous.filter((p) => p.releaseDigest !== release.releaseDigest),
    ].slice(0, LIBRARY_RETAINED_VERSIONS);
    const pin = { version: release.version, releaseDigest: release.releaseDigest };
    return applied(
      owner,
      installation.identity,
      await updateInstallation(db, owner, installation, { pin, previous }, now()),
    );
  }

  const provider: SkillProvider = {
    async list(principal: Principal | undefined): Promise<SkillEntry[]> {
      if (!principal) return [];
      const out: SkillEntry[] = [];
      for (const installation of await listInstallations(db, principal.subject, { enabledOnly: true })) {
        try {
          out.push((await built(installation.identity, installation)).skill.entry);
        } catch {
          // An installation that cannot be verified or read right now is left out, never served unverified.
        }
      }
      return out;
    },
    async get(uri, principal) {
      return (await provider.list(principal)).find((entry) => entry.uri === uri);
    },
    async read(uri, principal): Promise<SkillFileContent | undefined> {
      if (!principal) return undefined;
      for (const installation of await listInstallations(db, principal.subject, { enabledOnly: true })) {
        let state: { release: VerifiedRelease; skill: ReleaseSkill };
        try {
          state = await built(installation.identity, installation);
        } catch {
          continue;
        }
        const file = state.skill.files.get(uri);
        if (file) return { bytes: await readVerified(state.release, file), mimeType: mimeTypeFor(file.path) };
      }
      return undefined;
    },
  };

  return {
    provider,
    list: (owner) => listInstallations(db, owner),
    get: (owner, identity) => current(owner, identity),
    async install(owner, identity, version) {
      checkIdentity(identity);
      const existing = await findInstallation(db, owner, identity);
      if (!existing && (await countInstallations(db, owner)) >= MAX_LIBRARY_PACKAGES) {
        throw new SkillLibraryError(
          'limit_reached',
          `A library holds at most ${MAX_LIBRARY_PACKAGES} packages; remove one first`,
          409,
        );
      }
      const release = await fetchRelease(identity, version);
      if (existing) {
        if (existing.releaseDigest === release.releaseDigest) return { installation: existing, changed: false };
        return { installation: await moveTo(owner, existing, release), changed: true };
      }
      const pin = { version: release.version, releaseDigest: release.releaseDigest };
      if (!(await insertInstallation(db, owner, identity, pin, now()))) {
        const raced = await current(owner, identity);
        if (raced.releaseDigest === release.releaseDigest) return { installation: raced, changed: false };
        throw new SkillLibraryError('conflict', `${identity} was installed by another request; read it again`, 409);
      }
      return { installation: await current(owner, identity), changed: true };
    },
    async update(owner, identity, version, expectedRevision) {
      const installation = await current(owner, identity, expectedRevision);
      return moveTo(owner, installation, await fetchRelease(identity, version));
    },
    async rollback(owner, identity, expectedRevision) {
      const installation = await current(owner, identity, expectedRevision);
      const [target, ...rest] = installation.previous;
      if (!target) throw new SkillLibraryError('conflict', `${identity} has no earlier version to roll back to`, 409);
      try {
        await built(identity, target);
      } catch (error) {
        throw registryFailure(error);
      }
      const previous = [{ version: installation.version, releaseDigest: installation.releaseDigest }, ...rest];
      return applied(
        owner,
        identity,
        await updateInstallation(db, owner, installation, { pin: target, previous }, now()),
      );
    },
    async setEnabled(owner, identity, enabled, expectedRevision) {
      const installation = await current(owner, identity, expectedRevision);
      if (installation.enabled === enabled) return installation;
      return applied(owner, identity, await updateInstallation(db, owner, installation, { enabled }, now()));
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
