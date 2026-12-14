/**
 * The `subscriptions/v1` snapshot: one provider account's quota windows as one source observed them
 * at one moment ([ADR 0027](../../../../docs/adr/0027-subscriptions-v1-and-quota-storage.md)). A
 * device collector or an approved gateway adapter produces it; the gateway validates it, stores it
 * per binding and merges the samples of every binding of an account into one view, so a pool that
 * three devices report counts once.
 *
 * The validator is hand-written and fail-closed so that every implementation (this one and the Go
 * collector) reaches the same refusal code on the published fixtures
 * (`docs/conformance/subscriptions/v1/`). A document never names its owner: the owner is always the
 * authenticated principal that submits or reads it. No member may carry a token, an email address
 * or a local path; the identifier patterns leave no room for `@`, `/`, `\`, `.` or whitespace.
 */

export const SUBSCRIPTIONS_SCHEMA_VERSION = 'subscriptions/v1';

/** Largest serialized snapshot accepted, in UTF-8 bytes. */
export const MAX_SNAPSHOT_BYTES = 16_384;
/** Most pools (workspace and group pairs) one snapshot reports. */
export const MAX_POOLS = 32;
/** Most windows one pool reports. */
export const MAX_WINDOWS_PER_POOL = 8;
/** Longest window a snapshot may describe: 366 days. */
export const MAX_WINDOW_SECONDS = 31_622_400;
/** How far `usedPercent + remainingPercent` may stray from 100 when both are reported. */
export const PERCENT_TOLERANCE = 0.5;
/** Default age after which an observation reads as `stale`. */
export const DEFAULT_FRESH_SECONDS = 600;
/** How far past its receipt an observation may claim to be, before the gateway refuses it as `skew`. */
export const MAX_CLOCK_SKEW_SECONDS = 300;

export const SOURCE_KINDS = ['device', 'gateway'] as const;
export const SNAPSHOT_STATUSES = ['ok', 'partial', 'unknown', 'unsupported', 'error'] as const;
export const WINDOW_KINDS = ['session', 'five_hour', 'daily', 'weekly', 'monthly', 'other'] as const;
export const WINDOW_STATUSES = ['ok', 'limited', 'exhausted', 'unknown'] as const;
export const FRESHNESS = ['fresh', 'stale', 'expired'] as const;

export type SourceKind = (typeof SOURCE_KINDS)[number];
export type SnapshotStatus = (typeof SNAPSHOT_STATUSES)[number];
export type WindowKind = (typeof WINDOW_KINDS)[number];
export type WindowStatus = (typeof WINDOW_STATUSES)[number];
export type Freshness = (typeof FRESHNESS)[number];

/** Provider and integration names: `codex`, `agy`, `opencode_go`, `codex_app_server`. */
export const SLUG = /^[a-z][a-z0-9_-]{0,31}$/;
/** Plan and group labels as the provider names them, lower-cased: `pro`, `gemini-2.5-pro`. */
export const LABEL = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/**
 * A reporter-derived keyed digest of the provider's stable account identifier, never the identifier:
 * `akd1_` and the unpadded base64url of an HMAC-SHA-256 (exactly 43 characters, the last one carrying
 * only the digest's final 4 bits, so every digest has one spelling). The fixed prefix and length set
 * it apart from a raw provider id, a UUID or a bearer token, which are refused.
 */
export const ACCOUNT_KEY = /^akd1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
/** The prefix of {@link ACCOUNT_KEY}: account key digest, version 1. */
export const ACCOUNT_KEY_PREFIX = 'akd1_';
/** An opaque reference: a workspace digest, a device id or a gateway-assigned id. */
export const OPAQUE_REF = /^[A-Za-z0-9_-]{1,128}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface SnapshotSource {
  kind: SourceKind;
  integration: string;
}

export interface QuotaWindow {
  kind: WindowKind;
  durationSeconds: number | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetAt: string | null;
  status: WindowStatus;
}

export interface QuotaPool {
  workspace: string | null;
  group: string;
  windows: QuotaWindow[];
}

export interface SubscriptionSnapshot {
  schemaVersion: typeof SUBSCRIPTIONS_SCHEMA_VERSION;
  provider: string;
  plan: string | null;
  accountKey: string | null;
  source: SnapshotSource;
  observedAt: string;
  status: SnapshotStatus;
  pools: QuotaPool[];
}

export type SnapshotErrorCode =
  | 'too_large'
  | 'malformed'
  | 'schema_version'
  | 'unknown_field'
  | 'required'
  | 'type'
  | 'format'
  | 'range'
  | 'too_many'
  | 'duplicate'
  | 'inconsistent';

/** A refused snapshot: a stable code and the JSON Pointer of the offending member. Never its value. */
export class SubscriptionSnapshotError extends Error {
  constructor(
    readonly code: SnapshotErrorCode,
    readonly path: string,
  ) {
    super(`subscription snapshot refused: ${code} at ${path || '/'}`);
    this.name = 'SubscriptionSnapshotError';
  }
}

type Json = Record<string, unknown>;

function fail(code: SnapshotErrorCode, path: string): never {
  throw new SubscriptionSnapshotError(code, path);
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Refuses members outside `allowed` (first in document order), then absent `required` ones. */
function members(value: unknown, path: string, allowed: readonly string[]): Json {
  if (!isObject(value)) fail('type', path);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail('unknown_field', `${path}/${pointer(key)}`);
  for (const key of allowed) if (!(key in value)) fail('required', `${path}/${key}`);
  return value;
}

function pointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

function text(value: unknown, path: string, pattern: RegExp): string {
  if (typeof value !== 'string') fail('type', path);
  if (!pattern.test(value)) fail('format', path);
  return value;
}

function nullableText(value: unknown, path: string, pattern: RegExp): string | null {
  return value === null ? null : text(value, path, pattern);
}

function oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== 'string') fail('type', path);
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined) fail('format', path);
  return found;
}

/** Milliseconds of an RFC 3339 UTC timestamp (`Z` only), or a refusal for any other form or date. */
export function timestampMs(value: unknown, path: string): number {
  if (typeof value !== 'string') fail('type', path);
  if (!TIMESTAMP.test(value)) fail('format', path);
  const ms = Date.parse(value);
  // Date.parse rolls 2026-02-30 over into March; a round trip catches it.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) fail('format', path);
  return ms;
}

function timestamp(value: unknown, path: string): string {
  timestampMs(value, path);
  return value as string;
}

function nullableTimestamp(value: unknown, path: string): string | null {
  return value === null ? null : timestamp(value, path);
}

function percent(value: unknown, path: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('type', path);
  if (value < 0 || value > 100) fail('range', path);
  return value;
}

function duration(value: unknown, path: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) fail('type', path);
  if (value < 1 || value > MAX_WINDOW_SECONDS) fail('range', path);
  return value;
}

function list(value: unknown, path: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value)) fail('type', path);
  if (value.length > max) fail('too_many', path);
  if (value.length < min) fail('required', path);
  return value;
}

/**
 * What is left of a window, in percent: the reported remainder, else 100 minus the reported use,
 * else null. Null means unknown: never zero and never unlimited.
 */
export function effectiveRemaining(window: Pick<QuotaWindow, 'usedPercent' | 'remainingPercent'>): number | null {
  if (window.remainingPercent !== null) return window.remainingPercent;
  return window.usedPercent === null ? null : 100 - window.usedPercent;
}

function validateWindow(value: unknown, path: string): QuotaWindow {
  const raw = members(value, path, ['kind', 'durationSeconds', 'usedPercent', 'remainingPercent', 'resetAt', 'status']);
  const window: QuotaWindow = {
    kind: oneOf(raw.kind, `${path}/kind`, WINDOW_KINDS),
    durationSeconds: duration(raw.durationSeconds, `${path}/durationSeconds`),
    usedPercent: percent(raw.usedPercent, `${path}/usedPercent`),
    remainingPercent: percent(raw.remainingPercent, `${path}/remainingPercent`),
    resetAt: nullableTimestamp(raw.resetAt, `${path}/resetAt`),
    status: oneOf(raw.status, `${path}/status`, WINDOW_STATUSES),
  };
  const { usedPercent: used, remainingPercent: remaining } = window;
  if (used !== null && remaining !== null && Math.abs(used + remaining - 100) > PERCENT_TOLERANCE) {
    fail('inconsistent', `${path}/remainingPercent`);
  }
  const left = effectiveRemaining(window);
  // Unknown is its own state: a window with no figure must say so, and one that says so has none.
  if ((window.status === 'unknown') !== (left === null)) fail('inconsistent', `${path}/status`);
  // A true zero is exhausted, and exhausted means a true zero.
  if ((window.status === 'exhausted') !== (left === 0)) fail('inconsistent', `${path}/status`);
  return window;
}

function validatePool(value: unknown, path: string): QuotaPool {
  const raw = members(value, path, ['workspace', 'group', 'windows']);
  const pool: QuotaPool = {
    workspace: nullableText(raw.workspace, `${path}/workspace`, OPAQUE_REF),
    group: text(raw.group, `${path}/group`, LABEL),
    windows: [],
  };
  const seen = new Set<string>();
  list(raw.windows, `${path}/windows`, 1, MAX_WINDOWS_PER_POOL).forEach((entry, index) => {
    const window = validateWindow(entry, `${path}/windows/${index}`);
    const key = windowKey(window);
    if (seen.has(key)) fail('duplicate', `${path}/windows/${index}`);
    seen.add(key);
    pool.windows.push(window);
  });
  return pool;
}

/**
 * Validates a parsed `subscriptions/v1` snapshot. Checks run in a fixed order so every
 * implementation reports the same first violation: the schema version, then each object's unknown
 * members, its missing members and each member in declaration order, then the cross-member rules.
 */
export function validateSnapshot(value: unknown): SubscriptionSnapshot {
  if (!isObject(value)) fail('type', '');
  if (value.schemaVersion !== SUBSCRIPTIONS_SCHEMA_VERSION) fail('schema_version', '/schemaVersion');
  const raw = members(value, '', [
    'schemaVersion',
    'provider',
    'plan',
    'accountKey',
    'source',
    'observedAt',
    'status',
    'pools',
  ]);
  const source = members(raw.source, '/source', ['kind', 'integration']);
  const snapshot: SubscriptionSnapshot = {
    schemaVersion: SUBSCRIPTIONS_SCHEMA_VERSION,
    provider: text(raw.provider, '/provider', SLUG),
    plan: nullableText(raw.plan, '/plan', LABEL),
    accountKey: nullableText(raw.accountKey, '/accountKey', ACCOUNT_KEY),
    source: {
      kind: oneOf(source.kind, '/source/kind', SOURCE_KINDS),
      integration: text(source.integration, '/source/integration', SLUG),
    },
    observedAt: timestamp(raw.observedAt, '/observedAt'),
    status: oneOf(raw.status, '/status', SNAPSHOT_STATUSES),
    pools: [],
  };
  const seen = new Set<string>();
  list(raw.pools, '/pools', 0, MAX_POOLS).forEach((entry, index) => {
    const pool = validatePool(entry, `/pools/${index}`);
    const key = poolKey(pool);
    if (seen.has(key)) fail('duplicate', `/pools/${index}`);
    seen.add(key);
    snapshot.pools.push(pool);
  });
  // `ok` and `partial` report at least one pool; `unsupported` reports none.
  const needsPools = snapshot.status === 'ok' || snapshot.status === 'partial';
  if (needsPools && snapshot.pools.length === 0) fail('inconsistent', '/pools');
  if (snapshot.status === 'unsupported' && snapshot.pools.length > 0) fail('inconsistent', '/pools');
  return snapshot;
}

/** JSON's insignificant whitespace (RFC 8259): space, tab, line feed, carriage return. */
const JSON_SPACE = new Set([' ', '\t', '\n', '\r']);

/**
 * True when some object in `text` (already valid JSON) names one member twice, compared after
 * unescaping, so `"a"` and `"\u0061"` are the same name. Parsers disagree on which value such a
 * document means (first wins, last wins, or refused), so the contract refuses it.
 */
function repeatsMemberName(text: string): boolean {
  const objects: Array<Set<string> | null> = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      let next = end + 1;
      while (JSON_SPACE.has(text[next] ?? '')) next += 1;
      const names = objects.at(-1);
      if (text[next] === ':' && names) {
        const name = JSON.parse(text.slice(index, end + 1)) as string;
        if (names.has(name)) return true;
        names.add(name);
      }
      index = end + 1;
      continue;
    }
    if (char === '{') objects.push(new Set());
    else if (char === '[') objects.push(null);
    else if (char === '}' || char === ']') objects.pop();
    index += 1;
  }
  return false;
}

/**
 * Parses and validates serialized snapshot bytes or text, refusing oversized or malformed input
 * first: more than {@link MAX_SNAPSHOT_BYTES} UTF-8 bytes is `too_large`; bytes that are not UTF-8
 * (a byte order mark included), text that is not one JSON value, and an object that repeats a
 * member name are `malformed`. Numbers are judged by value, not spelling: `604800`, `604800.0` and
 * `6.048e5` are the same integer, and one too large for a finite double fails its member's type.
 */
export function parseSnapshot(input: string | Uint8Array): SubscriptionSnapshot {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  if (bytes.byteLength > MAX_SNAPSHOT_BYTES) fail('too_large', '');
  let parsed: unknown;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    fail('malformed', '');
  }
  if (repeatsMemberName(text)) fail('malformed', '');
  return validateSnapshot(parsed);
}

function poolKey(pool: Pick<QuotaPool, 'workspace' | 'group'>): string {
  return `${pool.workspace ?? ''}\u0000${pool.group}`;
}

function windowKey(window: Pick<QuotaWindow, 'kind' | 'durationSeconds'>): string {
  return `${window.kind}\u0000${window.durationSeconds ?? ''}`;
}

/** Where one window figure came from, in canonical (`toISOString`) UTC timestamps. */
export interface WindowProvenance {
  sourceKind: SourceKind;
  integration: string;
  bindingId: string;
  observedAt: string;
  receivedAt: string;
}

/** One window of one pool as one binding observed it: a stored sample or a flattened snapshot. */
export interface WindowObservation {
  workspace: string | null;
  group: string;
  window: QuotaWindow;
  provenance: WindowProvenance;
}

export interface UsageWindow extends QuotaWindow {
  freshness: Freshness;
  provenance: WindowProvenance;
}

export interface UsagePool {
  workspace: string | null;
  group: string;
  /** Distinct bindings (devices or gateway sources) that reported this pool. The pool counts once. */
  reporters: number;
  windows: UsageWindow[];
}

const canonical = (iso: string) => new Date(Date.parse(iso)).toISOString();

/** Flattens a validated snapshot that `bindingId` submitted and the gateway received at `receivedAt`. */
export function observationsOf(
  snapshot: SubscriptionSnapshot,
  bindingId: string,
  receivedAt: string,
): WindowObservation[] {
  return snapshot.pools.flatMap((pool) =>
    pool.windows.map((window) => ({
      workspace: pool.workspace,
      group: pool.group,
      window: { ...window, resetAt: window.resetAt === null ? null : canonical(window.resetAt) },
      provenance: {
        sourceKind: snapshot.source.kind,
        integration: snapshot.source.integration,
        bindingId,
        observedAt: canonical(snapshot.observedAt),
        receivedAt: canonical(receivedAt),
      },
    })),
  );
}

/**
 * What a snapshot does to the samples its binding stored before:
 * - `all`: `ok` and `unsupported` are complete reports, so they replace every earlier sample (a pool
 *   or window they no longer name goes away; `unsupported` leaves none).
 * - `named`: `partial` replaces the samples of the pools it names and keeps the others.
 * - `none`: `unknown` and `error` say the source could not observe; they keep every earlier sample,
 *   which ages to `stale` and then `expired`, and store none of the pools they carry.
 */
export function snapshotReplaces(status: SnapshotStatus): 'all' | 'named' | 'none' {
  if (status === 'ok' || status === 'unsupported') return 'all';
  return status === 'partial' ? 'named' : 'none';
}

/**
 * The samples one binding holds after it submits `snapshot`, given those it held before
 * ({@link snapshotReplaces}). The store applies the same rule in SQL; the fixtures pin it.
 */
export function retainedObservations(
  previous: readonly WindowObservation[],
  snapshot: SubscriptionSnapshot,
  bindingId: string,
  receivedAt: string,
): WindowObservation[] {
  const replaces = snapshotReplaces(snapshot.status);
  if (replaces === 'none') return [...previous];
  const incoming = observationsOf(snapshot, bindingId, receivedAt);
  if (replaces === 'all') return incoming;
  const named = new Set(snapshot.pools.map(poolKey));
  return [...previous.filter((observation) => !named.has(poolKey(observation))), ...incoming];
}

/**
 * `expired` once the window's reset time has passed (its figures describe a window that no longer
 * exists and need a fresh observation), otherwise `stale` past `maxAgeMs` since the observation,
 * otherwise `fresh`.
 */
export function freshnessOf(window: QuotaWindow, observedAt: string, now: number, maxAgeMs: number): Freshness {
  if (window.resetAt !== null && Date.parse(window.resetAt) <= now) return 'expired';
  return now - Date.parse(observedAt) > maxAgeMs ? 'stale' : 'fresh';
}

/** Newest observation first; ties go to the later receipt, then the smaller binding id. */
function newer(a: WindowObservation, b: WindowObservation): boolean {
  const observed = Date.parse(a.provenance.observedAt) - Date.parse(b.provenance.observedAt);
  if (observed !== 0) return observed > 0;
  const received = Date.parse(a.provenance.receivedAt) - Date.parse(b.provenance.receivedAt);
  if (received !== 0) return received > 0;
  return a.provenance.bindingId < b.provenance.bindingId;
}

/**
 * Merges the observations of one account into its pools. A pool is identified by workspace and
 * group, and a window by kind and duration, so the same pool reported by several bindings appears
 * once with, per window, the newest observation. The order is deterministic: pools by workspace
 * (none first) and group, windows by duration (unknown last) and kind.
 */
export function mergeObservations(
  observations: readonly WindowObservation[],
  now: number,
  maxAgeMs: number = DEFAULT_FRESH_SECONDS * 1000,
): UsagePool[] {
  const pools = new Map<
    string,
    { workspace: string | null; group: string; bindings: Set<string>; windows: Map<string, WindowObservation> }
  >();
  for (const observation of observations) {
    const key = poolKey(observation);
    let pool = pools.get(key);
    if (!pool) {
      pool = { workspace: observation.workspace, group: observation.group, bindings: new Set(), windows: new Map() };
      pools.set(key, pool);
    }
    pool.bindings.add(observation.provenance.bindingId);
    const slot = windowKey(observation.window);
    const current = pool.windows.get(slot);
    if (!current || newer(observation, current)) pool.windows.set(slot, observation);
  }
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...pools.values()]
    .sort((a, b) => byText(a.workspace ?? '', b.workspace ?? '') || byText(a.group, b.group))
    .map((pool) => ({
      workspace: pool.workspace,
      group: pool.group,
      reporters: pool.bindings.size,
      windows: [...pool.windows.values()]
        .sort(
          (a, b) =>
            (a.window.durationSeconds ?? Number.MAX_SAFE_INTEGER) -
              (b.window.durationSeconds ?? Number.MAX_SAFE_INTEGER) || byText(a.window.kind, b.window.kind),
        )
        .map(({ window, provenance }) => ({
          ...window,
          freshness: freshnessOf(window, provenance.observedAt, now, maxAgeMs),
          provenance: { ...provenance },
        })),
    }));
}
