/**
 * SkillX read API client over an injected `fetch`. Every local check (identity, version, digest, lock
 * host, listed path) runs before a request; every manifest is verified before use; every file is
 * checked against the verified manifest's size and sha256.
 */
import { SkillxError } from './errors.js';
import {
  defaultSleep,
  type FetchLike,
  type HttpAnswer,
  type SleepLike,
  skillxGet,
  type TransportConfig,
} from './http-transport.js';
import { checkPublisher } from './identity.js';
import { isReadable } from './manifest.js';
import {
  checkReleaseHeaders,
  parseReleaseList,
  pickLatestStable,
  type SkillxReleaseListEntry,
} from './release-selection.js';
import { DIGEST_PATTERN, isValidVersion, KEY_ID_PATTERN } from './schema-fields.js';
import { type SkillxSearchHit, searchCatalog } from './search.js';
import { sha256Hex, validateTreePath } from './skill-tree.js';
import {
  defaultTrustSet,
  type SkillxTrustSet,
  type VerifiedRelease,
  verifyReleaseManifest,
  withRevoked,
} from './verify.js';

export const SKILLX_DEFAULT_BASE_URL = 'https://skillx.sh';
export const SKILLX_CAPS = { manifest: 4 << 20, file: 32 << 20, list: 1 << 20, keys: 64 << 10 } as const;
export type SkillxWarning = 'keys_unavailable' | 'yanked';

/**
 * Supplies the SkillX bearer token, read once per operation. Return undefined for anonymous reads.
 * Entitled (paid/private) content is a gated seam: the token unlocks what SkillX entitles that token
 * to, and SkillX enforces it upstream; the gateway adds no entitlement decision of its own.
 */
export type SkillxTokenSource = () => string | undefined | Promise<string | undefined>;

export interface SkillxClientOptions {
  fetch?: FetchLike;
  /** HTTPS origin of the SkillX registry. Defaults to https://skillx.sh. */
  baseUrl?: string;
  token?: SkillxTokenSource;
  /** Trusted registry keys; defaults to the production SkillX key. */
  trust?: SkillxTrustSet;
  /** Per-attempt timeout; defaults to 2 minutes. */
  timeoutMs?: number;
  sleep?: SleepLike;
  random?: () => number;
  now?: () => number;
}

export interface ManifestRequest {
  identity: string;
  version: string;
  /** Pinned `releaseDigest`; selects the digest endpoint unless `byPackage`. Required when `locked`. */
  digest?: string;
  /**
   * Fetch through the package's own release path even when a digest is pinned, and require the
   * served manifest to carry that digest. The digest endpoint does not name the package, so two
   * packages with identical files at the same version cannot both be read through it.
   */
  byPackage?: boolean;
  /** A lock-driven read: a yanked release is served with a `yanked` warning instead of refused. */
  locked?: boolean;
  /** The host a lock recorded; must equal the configured host or nothing is sent. */
  lockHost?: string;
  signal?: AbortSignal;
}

export interface SkillxResult<T> {
  value: T;
  warnings: SkillxWarning[];
}

const API = '/api/v1';
const MAX_ATTEMPTS = 3;
const KEYS_TIMEOUT_MS = 10_000;
const META_TTL_MS = 60_000;

const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'private', 'home.arpa'];

/** Validate and normalize the configured origin: HTTPS, a DNS host, no credentials, path, query or fragment. */
export function normalizeBaseUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new SkillxError('source.untrusted', 'the SkillX base URL is not a URL');
  }
  const ipLiteral = url.hostname.startsWith('[') || /^[\d.]+$/.test(url.hostname);
  // Single-label names and private-use suffixes resolve inside the deployment's network, not on the internet.
  const host = url.hostname.replace(/\.$/, '');
  const localName =
    !host.includes('.') || PRIVATE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new SkillxError('source.untrusted', 'the SkillX base URL must be a bare https:// origin');
  }
  if (ipLiteral || localName) {
    throw new SkillxError('source.untrusted', 'the SkillX base URL must name a public DNS host, not an address');
  }
  return url;
}

export class SkillxClient {
  readonly host: string;
  private readonly transport: TransportConfig;
  private readonly tokenSource: SkillxTokenSource | undefined;
  private readonly baseTrust: SkillxTrustSet;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly revoked = new Set<string>();
  private keysCheckedAt = Number.NEGATIVE_INFINITY;
  private keysFailed = false;

  constructor(options: SkillxClientOptions = {}) {
    const url = normalizeBaseUrl(options.baseUrl ?? SKILLX_DEFAULT_BASE_URL);
    this.host = url.host;
    const fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.transport = {
      fetch: fetchFn,
      origin: url.origin,
      sleep: options.sleep ?? defaultSleep,
      random: options.random ?? Math.random,
    };
    this.tokenSource = options.token;
    this.baseTrust = options.trust ?? defaultTrustSet();
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.now = options.now ?? Date.now;
  }

  /** Current trust: configured keys plus every revocation learned from `/api/v1/keys` (only grows). */
  trust(): SkillxTrustSet {
    return withRevoked(this.baseTrust, this.revoked);
  }

  /** The advisory release list of a package. List entries are never a trust input. */
  async listReleases(identity: string, signal?: AbortSignal): Promise<SkillxReleaseListEntry[]> {
    checkPublisher(identity, 'skillx');
    const token = await this.token();
    const answer = await this.get(
      `${API}/packages/${identity}/releases`,
      SKILLX_CAPS.list,
      token,
      MAX_ATTEMPTS,
      signal,
    );
    return parseReleaseList(answer.body, identity);
  }

  /** The highest published stable non-prerelease version (contract section 2). */
  async resolveLatestVersion(identity: string, signal?: AbortSignal): Promise<string> {
    return pickLatestStable(identity, await this.listReleases(identity, signal));
  }

  /** Fetch and verify one release manifest, matched against the request and the unsigned headers. */
  async getManifest(rq: ManifestRequest): Promise<SkillxResult<VerifiedRelease>> {
    checkPublisher(rq.identity, 'skillx');
    if (rq.lockHost !== undefined && rq.lockHost.toLowerCase() !== this.host) {
      throw new SkillxError(
        'source.untrusted',
        `the lock records host ${rq.lockHost}, not ${this.host}; nothing was sent`,
      );
    }
    if (!isValidVersion(rq.version)) throw new SkillxError('source.not_found', 'the version is not SemVer');
    if (rq.digest !== undefined && !DIGEST_PATTERN.test(rq.digest)) {
      throw new SkillxError('source.not_found', 'the digest is not a sha256 tree digest');
    }
    if (rq.locked && rq.digest === undefined) {
      throw new SkillxError('source.untrusted', 'a locked reference must pin its release digest; nothing was sent');
    }
    const token = await this.token();
    const warnings = await this.refreshKeysWith(token, rq.signal);
    const version = encodeURIComponent(rq.version);
    const path =
      rq.digest && !rq.byPackage
        ? `${API}/releases/${rq.digest}/manifest?version=${version}`
        : `${API}/packages/${rq.identity}/releases/${version}`;
    const answer = await this.get(path, SKILLX_CAPS.manifest, token, MAX_ATTEMPTS, rq.signal);
    const release = await verifyReleaseManifest(answer.body, this.trust());
    if (
      release.identity !== rq.identity ||
      release.version !== rq.version ||
      (rq.digest && release.releaseDigest !== rq.digest)
    ) {
      throw new SkillxError('source.untrusted', 'the served manifest does not match the request');
    }
    if (checkReleaseHeaders(answer.headers, release, rq.locked === true) === 'yanked') warnings.push('yanked');
    if (release.kind !== 'skill')
      throw new SkillxError('source.unsupported', `release kind ${release.kind} is not skill`);
    return { value: release, warnings };
  }

  /** Read one listed, non-executable, non-script file of a verified release, checked against its sha256 and size. */
  async readFile(
    release: VerifiedRelease,
    path: string,
    options: { locked?: boolean; signal?: AbortSignal } = {},
  ): Promise<SkillxResult<Uint8Array>> {
    validateTreePath(path, 'path');
    const file = release.files.find((f) => f.path === path);
    if (!file)
      throw new SkillxError('source.not_found', `${path} is not listed in ${release.identity}@${release.version}`);
    if (!isReadable(release, file)) {
      throw new SkillxError(
        'source.unsupported',
        `${path} is executable or a declared script; read paths never request it`,
      );
    }
    const token = await this.token();
    const escaped = path.split('/').map(encodeURIComponent).join('/');
    const url = `${API}/releases/${release.releaseDigest}/files/${escaped}?version=${encodeURIComponent(release.version)}`;
    const answer = await this.get(url, Math.min(file.size, SKILLX_CAPS.file), token, MAX_ATTEMPTS, options.signal);
    const warnings: SkillxWarning[] = [];
    if (checkReleaseHeaders(answer.headers, release, options.locked === true) === 'yanked') warnings.push('yanked');
    const mode = answer.headers.get('x-skillx-file-mode');
    if (mode !== null && mode !== file.mode) throw new SkillxError('source.untrusted', 'X-SkillX-File-Mode disagrees');
    if (answer.body.length !== file.size || (await sha256Hex(answer.body)) !== file.sha256) {
      throw new SkillxError('source.untrusted', `${path} does not match its manifest size and sha256`);
    }
    return { value: answer.body, warnings };
  }

  /** Learn revoked key IDs from `/api/v1/keys`; non-fatal, one attempt, remembered for 60 s. */
  async refreshKeys(signal?: AbortSignal): Promise<SkillxWarning[]> {
    return this.refreshKeysWith(await this.token(), signal);
  }

  /** Anonymous catalog discovery. Results are untrusted, unsigned listings, never installable as-is. */
  async search(query: string, limit = 5, signal?: AbortSignal): Promise<SkillxSearchHit[]> {
    return (await this.discover(query, limit, false, signal)).listings;
  }

  /** Anonymous discovery with advisory public package names, never verified releases. */
  async searchWithReleases(query: string, limit = 5, signal?: AbortSignal) {
    return this.discover(query, limit, true, signal);
  }

  private discover(query: string, limit: number, includeReleases: boolean, signal?: AbortSignal) {
    return searchCatalog(
      (path, cap) => this.get(path, cap, undefined, 1, signal, KEYS_TIMEOUT_MS),
      query,
      limit,
      includeReleases,
    );
  }

  private async refreshKeysWith(token: string | undefined, signal?: AbortSignal): Promise<SkillxWarning[]> {
    if (this.now() - this.keysCheckedAt < META_TTL_MS) return this.keysFailed ? ['keys_unavailable'] : [];
    try {
      const answer = await this.get(`${API}/keys`, SKILLX_CAPS.keys, token, 1, signal, KEYS_TIMEOUT_MS);
      const doc = JSON.parse(new TextDecoder().decode(answer.body)) as { revoked?: unknown };
      if (!Array.isArray(doc.revoked)) throw new SkillxError('source.untrusted', 'malformed key list');
      for (const id of doc.revoked) if (typeof id === 'string' && KEY_ID_PATTERN.test(id)) this.revoked.add(id);
      this.keysFailed = false;
    } catch (err) {
      if (signal?.aborted) throw err;
      this.keysFailed = true;
    }
    this.keysCheckedAt = this.now();
    return this.keysFailed ? ['keys_unavailable'] : [];
  }

  private async token(): Promise<string | undefined> {
    let token: string | undefined;
    try {
      token = await this.tokenSource?.();
    } catch {
      // The cause is dropped on purpose: a token source error may embed the credential.
      throw new SkillxError('source.unauthorized', 'the SkillX token source failed; nothing was sent');
    }
    return token ? token : undefined;
  }

  private get(
    path: string,
    limit: number,
    token: string | undefined,
    attempts: number,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<HttpAnswer> {
    return skillxGet(this.transport, {
      path,
      limit,
      token,
      attempts,
      signal,
      timeoutMs: Math.min(this.timeoutMs, timeoutMs ?? this.timeoutMs),
    });
  }
}
