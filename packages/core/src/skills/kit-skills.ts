/**
 * Paid AgentKit kit skills, synced for each person who owns the kit (`KIT_SKILLS_ENABLED`, issue #69).
 *
 * Sync: the person's token is exchanged for the leases API, which lists the kit releases the
 * account may lease (`GET /api/agentkit/leases/kits`). For each owned kit the newest release on the
 * preferred channels whose SkillX bindings are published is leased, its bound `@agentkit/<slug>`
 * releases are verified (signed manifest, then signed kit binding) and each becomes a skill served
 * to that person only, at `skill://agentkit/<slug>/SKILL.md`. A sync is confirmed again (a new lease,
 * so a new entitlement check) once it is {@link KIT_SYNC_TTL_MS} old; a kit no longer listed loses
 * its skills at that check, and a revoked lease drops its sync at the next scheduled sweep.
 *
 * Storage: per owner, the verified manifest and the derived skill entry of each bound release. No
 * file bytes are ever stored or cached: every read fetches them from SkillX under a lease the
 * person holds at that moment, checks them against the signed manifest and serves them
 * `private, no-store`.
 */

import type { Principal } from '../auth/principal.js';
import { TokenExchangeError } from '../auth/token-exchange.js';
import { bearerTokenOf } from '../auth/verifier.js';
import type { SkillxClient } from '../skillx/client.js';
import { SkillxError } from '../skillx/errors.js';
import { splitIdentity } from '../skillx/identity.js';
import {
  type KitChannel,
  type KitLeaseClient,
  type KitLeaseConfig,
  KitLeaseError,
  type LeasableKit,
  type LeasePackage,
  pollLeaseRevocations,
  type VerifiedLease,
} from '../skillx/kit-lease.js';
import { buildReleaseSkill } from '../skillx/skillx-skill-provider.js';
import { type VerifiedRelease, verifyReleaseManifest } from '../skillx/verify.js';
import type { ChangeCommit, SqlDatabase } from '../store/sql.js';
import {
  dropKits,
  dropQuarantinedEntry,
  dropRevokedKitLeases,
  findKitEntry,
  isLeaseRevoked,
  type KitEntryRow,
  type KitSync,
  listFreshKitEntries,
  listKitEntries,
  listKitSyncs,
  MAX_KIT_ENTRIES_PER_OWNER,
  markNoKits,
  NO_KIT_MARKER,
  readKitSelection,
  readRevocationCursor,
  recordKitLease,
  recordRevokedLeases,
  saveKitSync,
  saveRevocationCursor,
  writeKitSelection,
} from './kit-skill-store.js';
import { libraryDocument } from './library-document.js';
import { mimeTypeFor, type SkillEntry, type SkillFileContent, type SkillProvider } from './skill-provider.js';

/** How long a sync serves before the entitlement is confirmed again with a new lease. */
export const KIT_SYNC_TTL_MS = 15 * 60_000;
/** After a sync failed for a reason other than entitlement, how long before it is tried again. */
export const KIT_SYNC_RETRY_MS = 60_000;
/** Longest one listing waits for a sync; the rest of the sync finishes in the background. */
export const KIT_LIST_BUDGET_MS = 3_000;
/**
 * Most SkillX reads (manifests and SKILL.md documents) one sync makes for skills it has not built
 * yet, so a sync stays well inside a Worker request's subrequest limit; a larger kit finishes over
 * the following listings.
 */
export const KIT_FETCHES_PER_SYNC = 24;
/** A kit not confirmed for this long is no longer listed or read, even while re-confirming fails. */
export const KIT_SERVE_LIMIT_MS = 2 * 15 * 60_000;
/** Kit releases tried per kit, newest first, before a kit is left unsynced for this round. */
export const KIT_CANDIDATES_PER_KIT = 3;
/** Revocation-list pages one scheduled sweep reads. */
export const KIT_REVOCATION_PAGES = 3;

export interface KitSkillsOptions {
  db: SqlDatabase;
  leases: KitLeaseClient;
  /** SkillX client whose signing keys verify manifests and bindings. */
  skillx: Pick<SkillxClient, 'refreshKeys' | 'trust'>;
  /** Channels synced, preferred first. */
  channels: readonly KitChannel[];
  now?: () => number;
  /** Keeps a sync that outlives its listing alive (Workers: `waitUntil`). */
  background?: (work: Promise<unknown>) => void;
}

/** One synced kit as the management API shows it. */
export interface KitSyncView {
  kit: string;
  channel: string;
  version: string;
  kitDigest: string;
  syncedAt: number;
  skills: { identity: string; version: string; releaseDigest: string; uri: string }[];
}

export interface KitSkills {
  provider: SkillProvider;
  /** The owner's synced kits, as stored. */
  status(owner: string): Promise<KitSyncView[]>;
  /** Sync now (entitlement checked again) and answer the result. */
  sync(principal: Principal): Promise<KitSyncView[]>;
  /** A leased directory. Reading it never switches on a skill. */
  catalog(principal: Principal): Promise<KitCatalog>;
  select(principal: Principal, change: KitSelectionChange, commit?: ChangeCommit): Promise<KitCatalog>;
}

export interface KitSelectionChange {
  revision: number;
  enabled: boolean;
  kit?: string | undefined;
  identity?: string | undefined;
}

export interface KitCatalog {
  revision: number;
  kits: {
    kit: string;
    state: 'available' | 'renewal_required' | 'unpublished';
    skills: { identity: string; selected: boolean; ready: boolean }[];
  }[];
}

/** A refusal the management API answers with a stable code. */
export class KitSkillsError extends Error {
  override name = 'KitSkillsError';
  constructor(
    readonly code: 'entitlement_required' | 'kit_skills_unavailable' | 'rate_limited' | 'conflict',
    message: string,
    readonly status: 403 | 409 | 429 | 503,
  ) {
    super(message);
  }
}

/** Whether an error says the person has no access (as opposed to a service being unreachable). */
function refusesAccess(error: unknown): boolean {
  if (error instanceof KitLeaseError) return error.code === 'entitlement_required';
  if (error instanceof TokenExchangeError) {
    return error.code === 'auth_required' || error.code === 'insufficient_scope' || error.code === 'access_denied';
  }
  return false;
}

/**
 * A 404 from agentkit.best or SkillX: the route, kit release or file is not there (SkillX answers
 * 404 on every lease route while its releases API or lease flags are off). It never says the
 * person lost access.
 */
function missing(error: unknown): boolean {
  return error instanceof KitLeaseError && error.code === 'not_found';
}

/** A release this gateway can never serve (no SKILL.md, over the limits, unmapped files). */
function unservable(error: unknown): boolean {
  return error instanceof SkillxError && (error.code === 'source.unsupported' || error.code === 'source.untrusted');
}

/** Only a person's own token syncs kits: service, enterprise and delegated principals never do. */
function eligible(principal: Principal | undefined): principal is Principal {
  return principal?.kind === 'user' && bearerTokenOf(principal) !== undefined;
}

function identityOfUri(uri: string): string | undefined {
  const match = /^skill:\/\/agentkit\/([a-z0-9][a-z0-9._-]*)\//.exec(uri);
  return match?.[1] ? `@agentkit/${match[1]}` : undefined;
}

function uriOf(identity: string): string {
  const { publisher, slug } = splitIdentity(identity);
  return `skill://${publisher}/${slug}/SKILL.md`;
}

function parseEntry(text: string): SkillEntry | undefined {
  try {
    return JSON.parse(text) as SkillEntry;
  } catch {
    return undefined;
  }
}

/** The manifest path a resource URI of `entry` names, or undefined when the entry does not list it. */
function pathOf(entry: SkillEntry, uri: string): string | undefined {
  const base = entry.uri.slice(0, -'SKILL.md'.length);
  if (!uri.startsWith(base) || entry.resources === 'dynamic') return undefined;
  if (!entry.resources.some((r) => r.uri === uri)) return undefined;
  try {
    return uri.slice(base.length).split('/').map(decodeURIComponent).join('/');
  } catch {
    return undefined;
  }
}

/** Candidate kit release packages, preferred channel first, newest first. */
function candidates(
  kit: LeasableKit,
  channels: readonly KitChannel[],
): (LeasePackage & { channel: KitChannel; version: string })[] {
  if (kit.refusal === 'renewal_required') return [];
  const out: (LeasePackage & { channel: KitChannel; version: string })[] = [];
  for (const channel of channels) {
    for (const release of kit.releases) {
      const digest = release.digests[0];
      if (release.channel === channel && digest) out.push({ id: kit.id, digest, channel, version: release.version });
    }
  }
  // The issuer lists up to five releases per channel. A full preferred channel
  // can predate SkillX publication, so reserve the last attempt for the other one.
  const picks = out.slice(0, KIT_CANDIDATES_PER_KIT);
  const fallback = out.find((candidate) => candidate.channel !== picks[0]?.channel);
  if (fallback && !picks.includes(fallback)) picks[picks.length - 1] = fallback;
  return picks;
}

export function createKitSkills(options: KitSkillsOptions): KitSkills {
  const { db, leases, skillx, channels } = options;
  const now = options.now ?? Date.now;
  const inflight = new Map<string, { revision: number; work: Promise<void> }>();
  const failedAt = new Map<string, number>();
  const recorded = new Set<string>();
  /** Releases that failed to build for good, by identity and digest: never retried by this isolate. */
  const unbuildable = new Set<string>();
  const manifests = new Map<string, Promise<VerifiedRelease | null>>();

  function keepAlive(work: Promise<unknown>): void {
    try {
      options.background?.(work);
    } catch {
      // The request already ended; the work still runs while the isolate lives.
    }
  }

  /** A stored manifest, verified again against the current SkillX keys (cached per isolate). */
  function verifiedManifest(
    row: Pick<KitEntryRow, 'identity' | 'releaseDigest' | 'manifest'>,
  ): Promise<VerifiedRelease | null> {
    const key = `${row.identity}@${row.releaseDigest}`;
    let cached = manifests.get(key);
    if (!cached) {
      cached = verifyReleaseManifest(new TextEncoder().encode(row.manifest), skillx.trust()).then(
        (release) =>
          release.identity === row.identity && release.releaseDigest === row.releaseDigest ? release : null,
        () => null,
      );
      if (manifests.size > 2048) manifests.clear();
      manifests.set(key, cached);
    }
    return cached;
  }

  async function leaseFor(principal: Principal, token: string, pkg: LeasePackage): Promise<VerifiedLease> {
    let lease = await leases.lease(token, principal, pkg);
    // The scheduled sweep records revoked leases; a lease this isolate still holds is replaced.
    if (await isLeaseRevoked(db, lease.leaseId)) {
      leases.revocations.add([{ leaseId: lease.leaseId, expiresAt: lease.expiresAt * 1000 }]);
      lease = await leases.lease(token, principal, pkg);
      if (await isLeaseRevoked(db, lease.leaseId)) {
        throw new KitLeaseError('entitlement_required', 'The entitlement lease was revoked');
      }
    }
    if (!recorded.has(lease.leaseId)) {
      await recordKitLease(db, {
        leaseId: lease.leaseId,
        owner: principal.subject,
        kitId: pkg.id,
        expiresAt: lease.expiresAt * 1000,
      });
      recorded.add(lease.leaseId);
      if (recorded.size > 4096) recorded.clear();
    }
    return lease;
  }

  /** Sync one kit to `candidate`; false when its bindings are not published (try the next one). */
  async function syncKit(
    principal: Principal,
    token: string,
    candidate: LeasePackage & { channel: KitChannel; version: string },
    budget: { fetches: number; skipped: number; reservePerRead: number },
    selection: { revision: number; selected: Set<string> | null; claimed: Set<string> },
  ): Promise<boolean> {
    const owner = principal.subject;
    const lease = await leaseFor(principal, token, candidate);
    const existing = await listKitEntries(db, owner, candidate.id);
    const known = new Map<string, VerifiedRelease>();
    for (const row of existing) {
      const release = await verifiedManifest(row);
      if (release) known.set(`${row.identity}@${row.releaseDigest}`, release);
    }
    const skippedBefore = budget.skipped;
    let skippedPublished = 0;
    const wanted = (identity: string) =>
      !selection.claimed.has(identity) &&
      (!selection.selected || selection.selected.has(`${candidate.id}/${identity}`));
    const bound = (
      await leases.boundReleases(
        lease,
        candidate,
        (identity, digest) => (wanted(identity) ? known.get(`${identity}@${digest}`) : undefined),
        budget,
        // Unpublished releases, and releases already known to be unbuildable, are not read again,
        // so they spend no budget.
        (identity, digest, state) => {
          if (state !== 'published') return true;
          if (wanted(identity) && !unbuildable.has(`${identity}@${digest}`)) return false;
          skippedPublished++;
          return true;
        },
      )
    ).filter((b) => b.state === 'published');
    let complete = budget.skipped === skippedBefore;
    // Bound but unbuildable releases still mean the bindings are published: keep this candidate.
    if (bound.length === 0 && complete && skippedPublished === 0) return false;
    const keep: string[] = [];
    const add: KitEntryRow[] = [];
    // Skills whose manifest was not read this time keep their older entry until the next run.
    if (!complete) {
      for (const row of existing) if (!leases.isQuarantined(row.releaseDigest)) keep.push(row.identity);
    }
    for (const { manifest } of bound) {
      const key = `${manifest.identity}@${manifest.releaseDigest}`;
      if (known.has(key)) {
        keep.push(manifest.identity);
        continue;
      }
      if (budget.fetches <= 0) {
        complete = false;
        // Keep the older release of this skill until the new one is built.
        if (existing.some((row) => row.identity === manifest.identity)) keep.push(manifest.identity);
        continue;
      }
      budget.fetches--;
      try {
        const skill = await buildReleaseSkill(manifest, async (file) =>
          libraryDocument(manifest, await leases.file(lease, manifest, file.path)),
        );
        add.push({
          identity: manifest.identity,
          kitId: candidate.id,
          version: manifest.version,
          releaseDigest: manifest.releaseDigest,
          manifest: new TextDecoder().decode(manifest.document),
          entry: JSON.stringify(skill.entry),
        });
      } catch (error) {
        if (error instanceof KitLeaseError && error.code === 'release_quarantined') continue;
        if (missing(error)) {
          // A file SkillX does not serve right now: build it again on the next sync, keeping any older entry.
          complete = false;
          if (existing.some((row) => row.identity === manifest.identity)) keep.push(manifest.identity);
          continue;
        }
        if (!unservable(error)) throw error;
        // A release this gateway cannot serve (no SKILL.md, over the limits) is left out for good.
        unbuildable.add(key);
        if (unbuildable.size > 4096) unbuildable.clear();
      }
    }
    await saveKitSync(
      db,
      owner,
      {
        kitId: candidate.id,
        channel: candidate.channel,
        version: candidate.version,
        kitDigest: candidate.digest,
        // An unfinished sync is due again at once, so the next listing builds the rest.
        syncedAt: complete ? now() : now() - KIT_SYNC_TTL_MS,
      },
      { keep, add },
      selection.revision,
    );
    for (const identity of keep) if (wanted(identity)) selection.claimed.add(identity);
    for (const entry of add) selection.claimed.add(entry.identity);
    return true;
  }

  async function runSync(principal: Principal): Promise<void> {
    const owner = principal.subject;
    const token = bearerTokenOf(principal);
    if (!token) return;
    await skillx.refreshKeys().catch(() => undefined);
    let kits: LeasableKit[];
    try {
      kits = await leases.leasableKits(token, principal);
    } catch (error) {
      if (refusesAccess(error) || missing(error)) {
        await markNoKits(db, owner, now());
        return;
      }
      throw error;
    }
    const owned = kits.filter((kit) => candidates(kit, channels).length > 0);
    const stored = await listKitSyncs(db, owner);
    const gone = stored.map((s) => s.kitId).filter((id) => id !== NO_KIT_MARKER && !owned.some((k) => k.id === id));
    await dropKits(db, owner, gone);
    if (owned.length === 0) {
      await markNoKits(db, owner, now());
      return;
    }
    if (stored.some((s) => s.kitId === NO_KIT_MARKER)) await dropKits(db, owner, [NO_KIT_MARKER]);
    // Each new manifest read keeps one fetch for its SKILL.md, so a kit with more new skills than the
    // budget still saves some on every sync instead of re-reading the same manifests forever.
    const budget = { fetches: KIT_FETCHES_PER_SYNC, skipped: 0, reservePerRead: 1 };
    // A shared identity has one MCP URI. The first verified selected binding by kit ID wins.
    const selection = { ...(await readKitSelection(db, owner)), claimed: new Set<string>() };
    owned.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let transient: unknown;
    for (const kit of owned) {
      let synced = false;
      let refused = 0;
      let unbound = 0;
      const tried = candidates(kit, channels);
      for (const candidate of tried) {
        try {
          if (await syncKit(principal, token, candidate, budget, selection)) {
            synced = true;
            break;
          }
          unbound++;
        } catch (error) {
          if (refusesAccess(error)) {
            refused++;
            continue;
          }
          if (missing(error)) {
            // SkillX does not know this kit release (or serves no leases): nothing to sync from it.
            unbound++;
            continue;
          }
          transient = error;
          break;
        }
      }
      if (synced) continue;
      if (refused === tried.length) {
        // Every release refused: the entitlement ended between the listing and the lease.
        await dropKits(db, owner, [kit.id]);
      } else if (refused + unbound === tried.length) {
        // No release of the kit has published skills yet: record that, so the kit is asked about
        // again only once the sync is due, never on every listing.
        await saveKitSync(
          db,
          owner,
          { kitId: kit.id, channel: '', version: '', kitDigest: '', syncedAt: now() },
          { keep: [], add: [] },
          selection.revision,
        );
      }
    }
    if (transient) throw transient;
  }

  /** Run (or join) the owner's sync; failures other than entitlement are remembered for a while. */
  function sync(principal: Principal, revision = 0): Promise<void> {
    const owner = principal.subject;
    const running = inflight.get(owner);
    if (running && running.revision >= revision) return running.work;
    // An in-flight sync may already have read the previous selection. Queue newer choices behind it.
    const work = (running?.work.catch(() => undefined) ?? Promise.resolve())
      .then(() => runSync(principal))
      .then(() => {
        failedAt.delete(owner);
      })
      .catch((error: unknown) => {
        failedAt.set(owner, now());
        throw error;
      })
      .finally(() => {
        if (inflight.get(owner)?.work === work) inflight.delete(owner);
      });
    inflight.set(owner, { revision, work });
    keepAlive(work.catch(() => undefined));
    return work;
  }

  function due(syncs: readonly KitSync[]): boolean {
    if (syncs.length === 0) return true;
    return syncs.some((s) => now() - s.syncedAt >= KIT_SYNC_TTL_MS);
  }

  /** Sync when due, waiting at most {@link KIT_LIST_BUDGET_MS}; serving never waits longer. */
  async function refreshIfDue(principal: Principal): Promise<void> {
    const owner = principal.subject;
    const last = failedAt.get(owner);
    if (last !== undefined && now() - last < KIT_SYNC_RETRY_MS) return;
    if (!due(await listKitSyncs(db, owner))) return;
    await startSync(principal);
  }

  async function startSync(principal: Principal, revision = 0): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, KIT_LIST_BUDGET_MS);
    });
    try {
      await Promise.race([sync(principal, revision).catch(() => undefined), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function entries(owner: string): Promise<SkillEntry[]> {
    const rows = await listFreshKitEntries(db, owner, now() - KIT_SERVE_LIMIT_MS);
    return rows
      .filter((row) => !leases.isQuarantined(row.releaseDigest))
      .map((row) => parseEntry(row.entry))
      .filter((e): e is SkillEntry => e !== undefined);
  }

  /** The caller's entry for a URI with its kit's sync, only while that sync is recent enough to serve. */
  async function owning(
    uri: string,
    principal: Principal | undefined,
  ): Promise<{ row: KitEntryRow; entry: SkillEntry; sync: KitSync } | undefined> {
    if (!eligible(principal)) return undefined;
    const identity = identityOfUri(uri);
    if (!identity) return undefined;
    const row = await findKitEntry(db, principal.subject, identity);
    const entry = row ? parseEntry(row.entry) : undefined;
    if (!row || !entry || leases.isQuarantined(row.releaseDigest)) return undefined;
    const sync = (await listKitSyncs(db, principal.subject)).find((s) => s.kitId === row.kitId);
    if (!sync?.kitDigest || now() - sync.syncedAt >= KIT_SERVE_LIMIT_MS) return undefined;
    return { row, entry, sync };
  }

  async function view(owner: string): Promise<KitSyncView[]> {
    const syncs = (await listKitSyncs(db, owner)).filter((s) => s.kitId !== NO_KIT_MARKER && s.kitDigest !== '');
    const rows = await listKitEntries(db, owner);
    const { selected } = await readKitSelection(db, owner);
    return syncs.map((s) => ({
      kit: s.kitId,
      channel: s.channel,
      version: s.version,
      kitDigest: s.kitDigest,
      syncedAt: s.syncedAt,
      skills: rows
        .filter((r) => !leases.isQuarantined(r.releaseDigest))
        .filter((r) => r.kitId === s.kitId && (!selected || selected.has(`${r.kitId}/${r.identity}`)))
        .map((r) => ({
          identity: r.identity,
          version: r.version,
          releaseDigest: r.releaseDigest,
          uri: uriOf(r.identity),
        })),
    }));
  }

  /** Read leased names only. Sync still verifies every binding, signed manifest and file. */
  async function catalog(principal: Principal, digests?: Map<string, string>): Promise<KitCatalog> {
    const owner = principal.subject;
    const token = bearerTokenOf(principal);
    if (!eligible(principal) || !token || !principal.scopes.includes('skills:read')) {
      throw new KitSkillsError(
        'entitlement_required',
        'Sign in again with skills:read to check your AgentKit purchases.',
        403,
      );
    }
    try {
      const owned = await leases.leasableKits(token, principal);
      const { revision, selected } = await readKitSelection(db, owner);
      const synced = await view(owner);
      const kits: KitCatalog['kits'] = [];
      for (const kit of owned) {
        const item: KitCatalog['kits'][number] = { kit: kit.id, state: kit.refusal ?? 'unpublished', skills: [] };
        kits.push(item);
        for (const candidate of candidates(kit, channels)) {
          try {
            const lease = await leaseFor(principal, token, candidate);
            const bindings = await leases.bindings(lease, candidate);
            const active = synced.find(
              (s) => s.kit === kit.id && s.kitDigest === candidate.digest && now() - s.syncedAt < KIT_SERVE_LIMIT_MS,
            );
            const names = new Set<string>();
            for (const b of bindings) {
              if (
                b?.state !== 'published' ||
                typeof b.identity !== 'string' ||
                !/^@agentkit\/[a-z0-9][a-z0-9._-]{0,63}$/.test(b.identity) ||
                names.has(b.identity)
              )
                continue;
              names.add(b.identity);
              digests?.set(`${kit.id}/${b.identity}`, b.releaseDigest);
              const ready = !!active?.skills.some(
                (s) => s.identity === b.identity && s.releaseDigest === b.releaseDigest,
              );
              item.skills.push({
                identity: b.identity,
                selected: selected?.has(`${kit.id}/${b.identity}`) ?? ready,
                ready,
              });
            }
            if (item.skills.length) {
              item.state = 'available';
              break;
            }
          } catch (error) {
            // A refusal for one package does not invalidate the account's listing or its other releases.
            if (error instanceof KitLeaseError && error.code === 'entitlement_required') continue;
            if (!missing(error)) throw error;
          }
        }
      }
      // An identity served by another selected kit shares the same MCP resource.
      const skills = kits.flatMap((kit) => kit.skills);
      const ready = new Set(skills.filter((skill) => skill.ready).map((skill) => skill.identity));
      for (const skill of skills) {
        if (!selected && ready.has(skill.identity)) skill.selected = true;
        skill.ready = skill.selected && ready.has(skill.identity);
      }
      return { revision, kits };
    } catch (error) {
      throw managementError(error);
    }
  }

  async function select(principal: Principal, change: KitSelectionChange, commit?: ChangeCommit): Promise<KitCatalog> {
    const digests = new Map<string, string>();
    const current = await catalog(principal, digests);
    const conflict = () => new KitSkillsError('conflict', 'Your kit selection changed. Refresh to see it.', 409);
    if (current.revision !== change.revision) throw conflict();
    // A temporarily unpublished kit must not lose its choices when another kit changes.
    const { selected: previous } = await readKitSelection(db, principal.subject);
    const selected = new Set(previous);
    let matched = false;
    for (const kit of current.kits) {
      for (const skill of kit.skills) {
        if ((!change.kit || kit.kit === change.kit) && (!change.identity || skill.identity === change.identity)) {
          matched = true;
          skill.selected = change.enabled;
        }
        const key = `${kit.kit}/${skill.identity}`;
        if (skill.selected) selected.add(key);
        else selected.delete(key);
      }
    }
    if (!matched)
      throw new KitSkillsError('entitlement_required', 'That kit or skill is unavailable for this account.', 403);
    if (selected.size > MAX_KIT_ENTRIES_PER_OWNER) {
      throw new KitSkillsError('conflict', `Choose at most ${MAX_KIT_ENTRIES_PER_OWNER} kit skills.`, 409);
    }
    if (!(await writeKitSelection(db, principal.subject, change.revision, selected, commit))) throw conflict();
    // Commit the allow-list before fetching anything. Longer verifications finish on later MCP listings.
    if (selected.size) await startSync(principal, current.revision + 1);
    const active = await view(principal.subject);
    const ready = new Set(
      active
        .filter((s) => now() - s.syncedAt < KIT_SERVE_LIMIT_MS)
        .flatMap((s) => s.skills.map((skill) => skill.identity)),
    );
    for (const kit of current.kits) {
      // Sync may just have discovered a quarantine for a binding the catalog still advertised.
      kit.skills = kit.skills.filter((skill) => {
        const digest = digests.get(`${kit.kit}/${skill.identity}`);
        return !digest || !leases.isQuarantined(digest);
      });
      if (!kit.skills.length && kit.state === 'available') kit.state = 'unpublished';
      for (const skill of kit.skills) {
        skill.ready = skill.selected && ready.has(skill.identity);
      }
    }
    return { ...current, revision: current.revision + 1 };
  }

  function managementError(error: unknown): KitSkillsError {
    if (error instanceof KitLeaseError && error.code === 'rate_limited') {
      return new KitSkillsError('rate_limited', 'Too many kit lease requests for this account. Try again later.', 429);
    }
    if (refusesAccess(error)) {
      return new KitSkillsError(
        'entitlement_required',
        'AgentKit refused this sign-in for kit skills. Sign in again with skills:read.',
        403,
      );
    }
    return new KitSkillsError(
      'kit_skills_unavailable',
      'AgentKit or SkillX is unreachable. Try again in a few minutes.',
      503,
    );
  }

  const provider: SkillProvider = {
    async list(principal) {
      if (!eligible(principal)) return [];
      await refreshIfDue(principal);
      return entries(principal.subject);
    },
    async get(uri, principal) {
      const found = await owning(uri, principal);
      return found?.entry.uri === uri ? found.entry : undefined;
    },
    async read(uri, principal): Promise<SkillFileContent | undefined> {
      const found = await owning(uri, principal);
      if (!found || !principal) return undefined;
      const path = pathOf(found.entry, uri);
      if (path === undefined) return undefined;
      const token = bearerTokenOf(principal);
      const { sync } = found;
      const release = await verifiedManifest(found.row);
      if (!token || !release) return undefined;
      try {
        const lease = await leaseFor(principal, token, { id: sync.kitId, digest: sync.kitDigest });
        const bytes = await leases.file(lease, release, path);
        return { bytes: path === 'SKILL.md' ? libraryDocument(release, bytes) : bytes, mimeType: mimeTypeFor(path) };
      } catch (error) {
        if (error instanceof KitLeaseError && error.code === 'release_quarantined') {
          await dropQuarantinedEntry(db, principal.subject, found.row);
          return undefined;
        }
        if (refusesAccess(error)) {
          // The entitlement ended: stop listing this kit until a sync finds it again.
          await dropKits(db, principal.subject, [sync.kitId]);
          return undefined;
        }
        // One file SkillX no longer serves is just absent; the rest of the kit stays listed.
        if (missing(error)) return undefined;
        throw error;
      }
    },
  };

  return {
    provider,
    status: view,
    catalog,
    select,
    async sync(principal) {
      if (!eligible(principal)) {
        throw new KitSkillsError(
          'entitlement_required',
          'Kit skills sync only for a person signed in with AgentKit',
          403,
        );
      }
      failedAt.delete(principal.subject);
      try {
        await sync(principal);
      } catch (error) {
        throw managementError(error);
      }
      return view(principal.subject);
    },
  };
}

/**
 * The scheduled revocation sweep: read the revocation list from the stored cursor (at most
 * {@link KIT_REVOCATION_PAGES} pages) and drop the sync of every owner and kit whose lease was
 * revoked, so the next listing asks agentkit.best again. Returns how many syncs were dropped.
 */
export async function sweepKitLeaseRevocations(
  db: SqlDatabase,
  config: KitLeaseConfig,
  fetchImpl: typeof fetch,
  now: number,
): Promise<number> {
  const cursor = await readRevocationCursor(db);
  const page = await pollLeaseRevocations(config, fetchImpl, {
    ...(cursor ? { cursor } : {}),
    maxPages: KIT_REVOCATION_PAGES,
    now: () => now,
  });
  await recordRevokedLeases(db, page.revoked, now);
  const dropped = await dropRevokedKitLeases(
    db,
    page.revoked.map((r) => r.leaseId),
    now,
  );
  if (page.cursor && page.cursor !== cursor) await saveRevocationCursor(db, page.cursor, now);
  return dropped;
}
