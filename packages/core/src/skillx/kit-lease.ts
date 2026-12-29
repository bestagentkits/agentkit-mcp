/**
 * Paid AgentKit kit reads through signed entitlement leases (issue #69; contracts: agentkit.best
 * `docs/features/agentkit-entitlement-leases.md`, SkillX `docs/api-reference.md` "Entitlement leases
 * for gateways" and "Kit bindings").
 *
 * Flow, per person and kit release:
 * 1. Exchange the person's AgentKit MCP token (RFC 8693, `agentkit-mcp-gateway` client) for a
 *    delegated token for `<issuer>/api/agentkit/leases`, then `POST /api/agentkit/leases` naming
 *    `{id: <kit>, digest}` and `audience` = this gateway's `MCP_RESOURCE_URL`. agentkit.best binds
 *    the lease `aud` to that resource (production `https://mcp.agentkit.best/mcp`); SkillX must list
 *    the same string in `SKILLX_LEASE_AUDIENCES`.
 * 2. Verify the lease (ES256, `typ: agentkit-lease+jwt`, issuer JWKS, `aud`, lifetime at most 24 h,
 *    the requested package) before use, and refuse it once the revocation list names its `jti`.
 * 3. `GET /api/v1/agentkit/kit-releases/<kit>/<digest>/bindings` with `Authorization: AgentKit-Lease`,
 *    read each bound manifest by `releaseDigest` (`?package=<identity>`), verify the manifest and
 *    then the binding with {@link verifyKitBinding}; only covered, verified releases are returned.
 *
 * A lease never acts as an account: it is sent only to SkillX lease-readable endpoints, never as a
 * Bearer token, and every lease read is answered and kept `private, no-store` (nothing here caches
 * content; only the lease itself is held, per subject, for at most 15 minutes after `iat`).
 */
import { createRemoteJWKSet, customFetch, decodeProtectedHeader, type JWTVerifyGetKey, jwtVerify } from 'jose';
import type { Principal } from '../auth/principal.js';
import type { DelegatedToken, TokenExchanger } from '../auth/token-exchange.js';
import type { GatewayConfig } from '../config.js';
import { readBoundedText } from '../net/bounded-body.js';
import { SKILLX_DEFAULT_BASE_URL } from './client.js';
import { type KitBinding, kitBindingCovers, verifyKitBinding } from './kit-binding.js';
import { type SkillxTrustSet, type VerifiedRelease, verifyReleaseManifest } from './verify.js';

export const LEASE_TYPE = 'agentkit-lease+jwt';
export const LEASE_SCHEME = 'AgentKit-Lease';
/** Longest lease lifetime agentkit.best issues and SkillX accepts. */
export const MAX_LEASE_SECONDS = 24 * 60 * 60;
/** SkillX honours a lease at most this long after `iat`. */
export const SKILLX_LEASE_WINDOW_SECONDS = 15 * 60;
/** A held lease is replaced this long before it stops reading at SkillX. */
export const LEASE_RENEW_MARGIN_SECONDS = 60;
/** Lease reads must never be stored by a shared cache. */
export const LEASE_CACHE_CONTROL = 'private, no-store';
const CLOCK_SKEW_SECONDS = 30;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** How long a manifest that failed verification is not fetched again: one sync period, so a key rotation heals soon. */
const REJECTED_MANIFEST_MS = 15 * 60 * 1000;

export type KitLeaseErrorCode =
  | 'entitlement_required'
  | 'not_found'
  | 'rate_limited'
  | 'lease_unavailable'
  | 'release_quarantined';

/** Only an explicit SkillX quarantine applies to one release. Other 403s still refuse the lease. */
async function quarantined(response: Response): Promise<boolean> {
  try {
    return JSON.parse(await readBoundedText(response, 8192))?.error?.code === 'release_quarantined';
  } catch {
    return false;
  }
}

/** A refused or failed lease step. Messages never carry a token or lease. */
export class KitLeaseError extends Error {
  override name = 'KitLeaseError';
  constructor(
    readonly code: KitLeaseErrorCode,
    message: string,
    readonly retryAfter?: string,
  ) {
    super(message);
  }
}

export interface LeasePackage {
  id: string;
  digest: string;
}

export interface VerifiedLease {
  /** The compact JWS, sent only as `AgentKit-Lease` to SkillX. */
  readonly token: string;
  readonly leaseId: string;
  readonly subject: string;
  readonly audience: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly packages: LeasePackage[];
}

export interface KitLeaseConfig {
  /** agentkit.best issuer, e.g. `https://agentkit.best`. */
  issuer: string;
  /** This gateway's resource (`MCP_RESOURCE_URL`): the lease audience. */
  audience: string;
  /** SkillX origin, e.g. `https://skillx.sh`. */
  skillxBaseUrl: string;
  /** Gateway client for the revocation list (`client_credentials`). */
  gatewayClient?: { clientId: string; readonly clientSecret: string };
}

export interface KitLeaseOptions {
  exchanger: TokenExchanger;
  /** SkillX signing keys; a function reads the current set, so keys SkillX rotates in are honoured. */
  trust: SkillxTrustSet | (() => SkillxTrustSet);
  fetch?: typeof fetch;
  now?: () => number;
  /** Issuer JWKS (tests); defaults to `<issuer>/.well-known/jwks.json`. */
  jwks?: JWTVerifyGetKey;
}

/** The leases API resource the delegated token is exchanged for. */
export function leaseApiResource(issuer: string): string {
  return `${issuer.replace(/\/$/, '')}/api/agentkit/leases`;
}

function samePackage(a: LeasePackage, b: LeasePackage): boolean {
  return a.id === b.id && a.digest === b.digest;
}

/** Verify a lease JWS against the issuer JWKS and this gateway's audience. */
export async function verifyLease(
  token: string,
  jwks: JWTVerifyGetKey,
  expected: { issuer: string; audience: string; now: number },
): Promise<VerifiedLease> {
  const refuse = (why: string) => new KitLeaseError('entitlement_required', `The entitlement lease ${why}`);
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    throw refuse('is not a JWS');
  }
  if (header.typ !== LEASE_TYPE) throw refuse(`type is not ${LEASE_TYPE}`);
  if (header.alg !== 'ES256') throw refuse('algorithm is not ES256');
  if (header.crit !== undefined) throw refuse('carries a crit header');
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, jwks, {
      algorithms: ['ES256'],
      typ: LEASE_TYPE,
      issuer: expected.issuer,
      audience: expected.audience,
      clockTolerance: CLOCK_SKEW_SECONDS,
      currentDate: new Date(expected.now * 1000),
      requiredClaims: ['sub', 'jti', 'iat', 'exp'],
    }));
  } catch {
    throw refuse('is expired, tampered, foreign-audience or from another issuer');
  }
  // jwtVerify accepts an array `aud` containing ours; a lease names exactly one gateway.
  if (payload.aud !== expected.audience) throw refuse('names another audience');
  const iat = payload.iat as number;
  const exp = payload.exp as number;
  if (exp - iat > MAX_LEASE_SECONDS) throw refuse('lifetime is over 24 hours');
  const packages = payload.packages;
  if (
    !Array.isArray(packages) ||
    packages.length === 0 ||
    packages.length > 16 ||
    !packages.every(
      (p) =>
        p !== null &&
        typeof p === 'object' &&
        typeof (p as LeasePackage).id === 'string' &&
        typeof (p as LeasePackage).digest === 'string' &&
        DIGEST.test((p as LeasePackage).digest),
    )
  ) {
    throw refuse('package list is invalid');
  }
  return {
    token,
    leaseId: String(payload.jti),
    subject: String(payload.sub),
    audience: expected.audience,
    issuedAt: iat,
    expiresAt: exp,
    packages: (packages as LeasePackage[]).map((p) => ({ id: p.id, digest: p.digest })),
  };
}

/** One poll of the revocation list: the leases listed after `cursor`, and the cursor to send next. */
export interface RevocationPage {
  revoked: { leaseId: string; expiresAt: number }[];
  cursor: string | undefined;
}

/**
 * Poll the revocation list of this gateway's audience with the gateway's own client-credentials
 * token, from `cursor` (omitted: the oldest live revocation), at most `maxPages` pages of up to 500.
 */
export async function pollLeaseRevocations(
  config: KitLeaseConfig,
  fetchImpl: typeof fetch,
  options: { cursor?: string; maxPages?: number; now?: () => number } = {},
): Promise<RevocationPage> {
  const client = config.gatewayClient;
  if (!client) throw new KitLeaseError('lease_unavailable', 'The gateway client is not configured');
  const now = options.now ?? Date.now;
  const issuer = config.issuer.replace(/\/$/, '');
  const tokenResponse = await fetchImpl(`${issuer}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: client.clientId,
      client_secret: client.clientSecret,
      resource: leaseApiResource(issuer),
      scope: 'leases:revocations:read',
    }),
  });
  if (!tokenResponse.ok) throw new KitLeaseError('lease_unavailable', 'The revocation list token was refused');
  const { access_token: accessToken } = (await tokenResponse.json()) as { access_token?: string };
  if (typeof accessToken !== 'string') throw new KitLeaseError('lease_unavailable', 'No revocation list token');
  const revoked: RevocationPage['revoked'] = [];
  let cursor = options.cursor;
  for (let page = 0; page < (options.maxPages ?? 100); page++) {
    const url = new URL(`${leaseApiResource(issuer)}/revoked`);
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetchImpl(url.toString(), {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    });
    if (!response.ok) throw new KitLeaseError('lease_unavailable', `The revocation list answered ${response.status}`);
    const body = (await response.json()) as {
      audience?: string;
      revoked?: { leaseId: string; expiresAt: string }[];
      nextCursor?: string;
      hasMore?: boolean;
    };
    if (body.audience !== config.audience) {
      throw new KitLeaseError('lease_unavailable', 'The revocation list is for another audience');
    }
    for (const entry of body.revoked ?? []) {
      if (typeof entry?.leaseId !== 'string') continue;
      revoked.push({
        leaseId: entry.leaseId,
        expiresAt: Date.parse(entry.expiresAt) || now() + MAX_LEASE_SECONDS * 1000,
      });
    }
    if (body.nextCursor) cursor = body.nextCursor;
    if (!body.hasMore) break;
  }
  return { revoked, cursor };
}

/**
 * Revoked lease IDs of this gateway's audience, polled with the gateway's own client-credentials
 * token and an opaque cursor. A listed lease is never presented again.
 */
export class LeaseRevocations {
  private readonly revoked = new Map<string, number>();
  private cursor: string | undefined;

  constructor(
    private readonly config: KitLeaseConfig,
    private readonly fetchImpl: typeof fetch,
    private readonly now: () => number,
  ) {}

  has(leaseId: string): boolean {
    return this.revoked.has(leaseId);
  }

  /** Mark leases revoked (for example from a poll another process made). */
  add(entries: readonly { leaseId: string; expiresAt: number }[]): number {
    let added = 0;
    const now = this.now();
    for (const [id, expiresAt] of this.revoked) if (expiresAt <= now) this.revoked.delete(id);
    for (const entry of entries) {
      if (entry.expiresAt <= now) continue;
      if (!this.revoked.has(entry.leaseId)) added++;
      this.revoked.set(entry.leaseId, entry.expiresAt);
    }
    return added;
  }

  /** Poll every page once. Expired entries are dropped. Returns the number of newly listed leases. */
  async poll(): Promise<number> {
    const page = await pollLeaseRevocations(this.config, this.fetchImpl, {
      ...(this.cursor ? { cursor: this.cursor } : {}),
      now: this.now,
    });
    this.cursor = page.cursor;
    return this.add(page.revoked);
  }
}

export type KitChannel = 'stable' | 'beta';

export interface LeasableKitRelease {
  channel: KitChannel;
  version: string;
  /** `sha256:<hex>` digests of the version's kit release artifacts (one per runtime). */
  digests: string[];
}

export interface LeasableKit {
  /** Registry kit ID, e.g. `engineer`. */
  id: string;
  /** Newest first per channel. */
  releases: LeasableKitRelease[];
  /** Set when the kit is owned but every release is outside the account's update window. */
  refusal?: 'renewal_required';
}

const KIT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface BoundRelease {
  binding: KitBinding;
  manifest: VerifiedRelease;
  state: string;
}

interface BindingsAnswer {
  kit?: unknown;
  kitReleaseDigest?: unknown;
  bindings?: { identity: string; version: string; releaseDigest: string; state: string; binding: string }[];
}

/** One gateway's lease client: one per runtime, so held leases are reused across calls. */
export class KitLeaseClient {
  readonly revocations: LeaseRevocations;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly jwks: JWTVerifyGetKey;
  private readonly held = new Map<string, VerifiedLease>();
  /** Manifests that failed verification, by `identity@digest`. */
  private readonly rejected = new Map<string, number>();
  /** SkillX quarantine covers the same tree across releases, regardless of the viewer. */
  private readonly quarantines = new Map<string, number>();

  constructor(
    private readonly config: KitLeaseConfig,
    private readonly options: KitLeaseOptions,
  ) {
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? Date.now;
    this.jwks =
      options.jwks ??
      createRemoteJWKSet(new URL(`${config.issuer.replace(/\/$/, '')}/.well-known/jwks.json`), {
        [customFetch]: (url, init) => this.fetchImpl(url, init),
      });
    this.revocations = new LeaseRevocations(config, this.fetchImpl, this.now);
  }

  private seconds(): number {
    return Math.floor(this.now() / 1000);
  }

  private trust(): SkillxTrustSet {
    const { trust } = this.options;
    return typeof trust === 'function' ? trust() : trust;
  }

  /** A delegated token for the leases API: the person's token exchanged, never sent itself. */
  private async delegated(subjectToken: string, principal: Principal): Promise<DelegatedToken> {
    return this.options.exchanger.exchange({
      subjectToken,
      principal,
      audience: leaseApiResource(this.config.issuer.replace(/\/$/, '')),
      scopes: ['skills:read'],
    });
  }

  /**
   * The kit releases the person may lease, newest first per channel (agentkit.best
   * `GET /api/agentkit/leases/kits`). Kits the person does not own are not listed.
   */
  async leasableKits(subjectToken: string, principal: Principal, channel?: KitChannel): Promise<LeasableKit[]> {
    const delegated = await this.delegated(subjectToken, principal);
    const url = new URL(`${leaseApiResource(this.config.issuer.replace(/\/$/, ''))}/kits`);
    if (channel) url.searchParams.set('channel', channel);
    const response = await this.fetchImpl(url.toString(), {
      headers: { authorization: `Bearer ${delegated.accessToken}`, accept: 'application/json' },
      cache: 'no-store',
    });
    if (response.status === 429) {
      throw new KitLeaseError(
        'rate_limited',
        'Too many kit listings',
        response.headers.get('retry-after') ?? undefined,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new KitLeaseError('entitlement_required', 'The account cannot list kit releases for this gateway');
    }
    // An authorization server without the listing (not deployed yet) serves no kit to anyone.
    if (response.status === 404) throw new KitLeaseError('not_found', 'The authorization server lists no kit releases');
    if (!response.ok) throw new KitLeaseError('lease_unavailable', `The kit listing answered ${response.status}`);
    const body = (await response.json()) as { audience?: unknown; kits?: unknown };
    if (body.audience !== this.config.audience || !Array.isArray(body.kits)) {
      throw new KitLeaseError('lease_unavailable', 'The kit listing is for another gateway or malformed');
    }
    const kits: LeasableKit[] = [];
    for (const raw of body.kits as unknown[]) {
      const kit = raw as { id?: unknown; releases?: unknown; refusal?: unknown };
      if (typeof kit?.id !== 'string' || !KIT_ID.test(kit.id) || !Array.isArray(kit.releases)) continue;
      const releases: LeasableKitRelease[] = [];
      for (const r of kit.releases as unknown[]) {
        const release = r as { channel?: unknown; version?: unknown; digests?: unknown };
        if (release?.channel !== 'stable' && release?.channel !== 'beta') continue;
        if (typeof release.version !== 'string' || release.version.length > 64 || !Array.isArray(release.digests))
          continue;
        const digests = (release.digests as unknown[]).filter(
          (d): d is string => typeof d === 'string' && DIGEST.test(d),
        );
        if (digests.length > 0) releases.push({ channel: release.channel, version: release.version, digests });
      }
      kits.push({
        id: kit.id,
        releases,
        ...(kit.refusal === 'renewal_required' ? { refusal: 'renewal_required' } : {}),
      });
    }
    if (body.kits.length && !kits.length) {
      throw new KitLeaseError('lease_unavailable', 'The kit listing contained no usable account records');
    }
    return kits;
  }

  /** Whether a held lease may still be presented to SkillX now. */
  private usable(lease: VerifiedLease): boolean {
    const until = Math.min(lease.expiresAt, lease.issuedAt + SKILLX_LEASE_WINDOW_SECONDS) - LEASE_RENEW_MARGIN_SECONDS;
    return this.seconds() < until && !this.revocations.has(lease.leaseId);
  }

  /** A verified lease for `pkg`, held per subject for at most the SkillX window. */
  async lease(subjectToken: string, principal: Principal, pkg: LeasePackage): Promise<VerifiedLease> {
    const key = `${principal.subject}\n${pkg.id}\n${pkg.digest}`;
    const held = this.held.get(key);
    if (held && this.usable(held)) return held;
    this.held.delete(key);
    const issuer = this.config.issuer.replace(/\/$/, '');
    const delegated = await this.delegated(subjectToken, principal);
    const response = await this.fetchImpl(leaseApiResource(issuer), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${delegated.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        // Release candidates also carry local ranking metadata. The issuer accepts only this pair.
        packages: [{ id: pkg.id, digest: pkg.digest }],
        audience: this.config.audience,
        ttlSeconds: SKILLX_LEASE_WINDOW_SECONDS,
      }),
    });
    if (response.status === 429) {
      throw new KitLeaseError(
        'rate_limited',
        'Too many lease requests',
        response.headers.get('retry-after') ?? undefined,
      );
    }
    if (response.status === 403 || response.status === 404) {
      throw new KitLeaseError('entitlement_required', `You are not entitled to kit ${pkg.id} at ${pkg.digest}`);
    }
    if (!response.ok) throw new KitLeaseError('lease_unavailable', `The lease service answered ${response.status}`);
    const body = (await response.json()) as { lease?: unknown };
    if (typeof body.lease !== 'string') throw new KitLeaseError('lease_unavailable', 'The lease service sent no lease');
    const lease = await verifyLease(body.lease, this.jwks, {
      issuer,
      audience: this.config.audience,
      now: this.seconds(),
    });
    if (lease.subject !== principal.subject)
      throw new KitLeaseError('entitlement_required', 'The lease names another person');
    if (!lease.packages.some((p) => samePackage(p, pkg))) {
      throw new KitLeaseError('entitlement_required', 'The lease does not name the requested kit release');
    }
    if (!this.usable(lease)) throw new KitLeaseError('entitlement_required', 'The lease is revoked or already expired');
    this.held.set(key, lease);
    return lease;
  }

  isQuarantined(digest: string): boolean {
    const at = this.quarantines.get(digest);
    return at !== undefined && this.now() - at < REJECTED_MANIFEST_MS;
  }

  private async skillxGet(lease: VerifiedLease, path: string, digest?: string): Promise<Response> {
    // Checked again on every read: a revoked or aged lease is never presented.
    if (!this.usable(lease)) throw new KitLeaseError('entitlement_required', 'The lease is revoked or expired');
    const response = await this.fetchImpl(new URL(path, this.config.skillxBaseUrl).toString(), {
      headers: { authorization: `${LEASE_SCHEME} ${lease.token}`, accept: 'application/json' },
      cache: 'no-store',
    });
    if (response.status === 403) {
      if (digest && (await quarantined(response))) {
        if (this.quarantines.size >= 4096) this.quarantines.clear();
        this.quarantines.set(digest, this.now());
        throw new KitLeaseError('release_quarantined', 'SkillX has quarantined this release');
      }
      throw new KitLeaseError('entitlement_required', 'SkillX refused the lease');
    }
    if (response.status === 404) throw new KitLeaseError('not_found', 'SkillX has no such kit release for this lease');
    if (response.status === 429) {
      throw new KitLeaseError(
        'rate_limited',
        'SkillX rate limited lease reads',
        response.headers.get('retry-after') ?? undefined,
      );
    }
    if (response.status === 401) throw new KitLeaseError('lease_unavailable', 'SkillX does not accept leases yet');
    if (!response.ok) throw new KitLeaseError('lease_unavailable', `SkillX answered ${response.status}`);
    return response;
  }

  /** The leased directory is advisory. Only boundReleases can authorize a file read. */
  async bindings(lease: VerifiedLease, pkg: LeasePackage): Promise<NonNullable<BindingsAnswer['bindings']>> {
    if (!lease.packages.some((p) => samePackage(p, pkg))) {
      throw new KitLeaseError('entitlement_required', 'The lease does not name the requested kit release');
    }
    if (!KIT_ID.test(pkg.id) || !DIGEST.test(pkg.digest)) {
      throw new KitLeaseError('not_found', 'Not a kit release');
    }
    const answer = (await (
      await this.skillxGet(lease, `/api/v1/agentkit/kit-releases/${pkg.id}/${pkg.digest}/bindings`)
    ).json()) as BindingsAnswer;
    if (answer.kit !== pkg.id || answer.kitReleaseDigest !== pkg.digest || !Array.isArray(answer.bindings)) {
      throw new KitLeaseError('lease_unavailable', 'SkillX answered bindings for another kit release');
    }
    return answer.bindings.filter((entry) => !this.isQuarantined(entry?.releaseDigest));
  }

  /**
   * Releases bound to `pkg` that the lease covers, each with its verified manifest and binding. A
   * binding that fails verification or does not cover the lease package is dropped.
   */
  async boundReleases(
    lease: VerifiedLease,
    pkg: LeasePackage,
    /** Manifests already verified and kept, by identity and release digest: not read again. */
    known?: (identity: string, releaseDigest: string) => VerifiedRelease | undefined,
    /**
     * Manifest reads this call may make; each read takes one. Bindings past the budget are left
     * out and counted in `skipped`, so a large kit is read over several calls. `reservePerRead`
     * keeps that many fetches unspent for each manifest read, for the caller's follow-up reads of
     * that release (its SKILL.md), so every call can finish what it starts instead of spending the
     * whole budget on manifests.
     */
    budget?: { fetches: number; skipped: number; reservePerRead?: number },
    /**
     * Bindings the caller will not use (for example a yanked release, or one it cannot build): left
     * out before their manifest is read, so they spend no budget.
     */
    skip?: (identity: string, releaseDigest: string, state: string) => boolean,
  ): Promise<BoundRelease[]> {
    const bindings = await this.bindings(lease, pkg);
    const out: BoundRelease[] = [];
    const reservePerRead = Math.max(0, budget?.reservePerRead ?? 0);
    let reserved = 0;
    for (const entry of bindings) {
      if (typeof entry?.binding !== 'string' || !DIGEST.test(String(entry.releaseDigest))) continue;
      let manifest = known?.(entry.identity, entry.releaseDigest) ?? null;
      if (!manifest) {
        if (skip?.(entry.identity, entry.releaseDigest, String(entry.state))) continue;
        const rejectedAt = this.rejected.get(`${entry.identity}@${entry.releaseDigest}`);
        if (rejectedAt !== undefined && this.now() - rejectedAt < REJECTED_MANIFEST_MS) continue;
        if (budget && budget.fetches - reserved < 1 + reservePerRead) {
          budget.skipped++;
          continue;
        }
        if (budget) {
          budget.fetches--;
          reserved += reservePerRead;
        }
        try {
          manifest = await this.manifest(lease, entry.identity, entry.releaseDigest);
        } catch (error) {
          if (error instanceof KitLeaseError && error.code === 'release_quarantined') {
            // No file read will follow this manifest refusal.
            reserved -= reservePerRead;
            continue;
          }
          throw error;
        }
      }
      if (!manifest) continue;
      const result = await verifyKitBinding(entry.binding, this.trust(), manifest);
      if (!result.valid || !kitBindingCovers(result.binding, pkg)) continue;
      out.push({ binding: result.binding, manifest, state: String(entry.state) });
    }
    return out;
  }

  /** The verified manifest of `identity` at `releaseDigest`, or null when it does not verify or match. */
  async manifest(lease: VerifiedLease, identity: string, releaseDigest: string): Promise<VerifiedRelease | null> {
    if (!/^@agentkit\/[a-z0-9][a-z0-9._-]*$/.test(identity)) return null;
    const response = await this.skillxGet(
      lease,
      `/api/v1/releases/${releaseDigest}/manifest?package=${encodeURIComponent(identity)}`,
      releaseDigest,
    );
    // A failed body read is a transient error, never remembered as a rejected manifest.
    const document = new Uint8Array(await response.arrayBuffer());
    let manifest: VerifiedRelease | null = null;
    try {
      const verified = await verifyReleaseManifest(document, this.trust());
      if (verified.identity === identity && verified.releaseDigest === releaseDigest) manifest = verified;
    } catch {
      manifest = null;
    }
    if (!manifest) {
      if (this.rejected.size >= 4096) this.rejected.clear();
      this.rejected.set(`${identity}@${releaseDigest}`, this.now());
    }
    return manifest;
  }

  /** A file of a verified bound release, by its manifest path; the bytes are checked against the manifest. */
  async file(lease: VerifiedLease, release: VerifiedRelease, path: string): Promise<Uint8Array> {
    const entry = release.files.find((f) => f.path === path);
    if (!entry) throw new KitLeaseError('not_found', 'No such file in the release');
    const response = await this.skillxGet(
      lease,
      `/api/v1/releases/${release.releaseDigest}/files/${path.split('/').map(encodeURIComponent).join('/')}?package=${encodeURIComponent(release.identity)}`,
      release.releaseDigest,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
    if (bytes.length !== entry.size || hex !== entry.sha256) {
      throw new KitLeaseError('lease_unavailable', 'SkillX served a file that differs from the signed manifest');
    }
    return bytes;
  }
}

/** The lease client's settings for a gateway: its issuer, its own resource as audience, its SkillX. */
export function kitLeaseConfigOf(config: GatewayConfig): KitLeaseConfig {
  return {
    issuer: config.issuer,
    audience: config.resourceUrl,
    skillxBaseUrl: config.skillLibrary?.baseUrl ?? SKILLX_DEFAULT_BASE_URL,
    ...(config.gatewayClient ? { gatewayClient: config.gatewayClient } : {}),
  };
}
