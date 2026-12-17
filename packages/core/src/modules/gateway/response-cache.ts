import type { CallToolResult } from '@modelcontextprotocol/server';
import { scrubCredentialText } from '../../audit/audit.js';
import { enterpriseLabel, type Principal, serviceOwnerLabel } from '../../auth/principal.js';
import type { CatalogTool } from '../../catalog/index.js';
import { logFailure } from '../../observability/log-line.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import type { GatewayContext } from './context.js';
import type { ExposureProfile } from './profile-store.js';
import {
  ALL_CONNECTIONS,
  MAX_CACHE_ENTRY_BYTES,
  probeCache,
  purgeStatements,
  readEntry,
  statsStatement,
  storeEntry,
} from './response-cache-store.js';

/**
 * The opt-in response cache of the governed call path (ADR 0032). It is consulted only from
 * `invokeTool`, only with `GATEWAY_RESPONSE_CACHE_ENABLED`, and only after every check a call to
 * the upstream would pass: the rate limit, discovery and the exposure profile, the fingerprint,
 * an `allow` invoke policy (an approval requirement is never answered from the cache), argument
 * validation and the argument digest. So access revoked after an entry was stored denies the call
 * before the cache is read.
 *
 * A call is cacheable only when all of these hold, and otherwise goes upstream untouched:
 * - the owner reviewed a cache rule for this tool at its current fingerprint (a changed definition
 *   disables the rule until it is reviewed again), and the gateway classifies the tool `read`;
 * - the connection is `connected` and its credential identity can be read (a credential-bearing
 *   connection without a stored credential bypasses);
 * - no approval id or approval state rides on the call and it is not an MCP Apps view call.
 *
 * The key is the SHA-256 of a canonical tuple of every partition the issue names that the gateway
 * knows: owner, principal (subject, kind, client, grant, actor chain, service owner, enterprise
 * grant), effective exposure profile and its revision, connection, negotiated protocol revision,
 * credential identity (sealed envelope key id and IV; never the secret), deployment environment and
 * resource (the execution location), tool, fingerprint and the argument digest (inputs, pagination
 * and projection all live in the arguments). The tuple holds no argument value and no secret.
 *
 * Only successful, text-only results (text content and structured content) of at most
 * {@link MAX_CACHE_ENTRY_BYTES} (and the deployment's result cap) are stored; a result with a resource,
 * link, image or audio, an error, an unknown result shape, an upstream `no-store`, or text that looks
 * like a credential is not. Entries are sealed with the data keyring under the owner and connection,
 * and the sealed blob repeats its key, so a row moved under another key never opens.
 */

/** `_meta` key of the cache source, age and expiry on a result a rule applied to. */
export const CACHE_META_KEY = 'best.agentkit/cache';
/**
 * `_meta` key an upstream may set on a tool result to restrict caching, in `Cache-Control` syntax:
 * `no-store` or `no-cache` keeps the result out of the cache, `max-age=<seconds>` shortens its TTL
 * (0 keeps it out). The rule's TTL is never lengthened.
 */
export const CACHE_CONTROL_META_KEY = 'best.agentkit/cache-control';
const SEAL_PURPOSE = 'gateway.response-cache';
/** Result fields a cacheable result may carry; anything else is an unknown shape and bypasses. */
const KNOWN_RESULT_KEYS = new Set([
  'content',
  'structuredContent',
  '_meta',
  'isError',
  'resultType',
  'ttlMs',
  'cacheScope',
]);
/** Object keys whose presence marks a result as holding credentials, whatever their value. */
const SENSITIVE_KEY = /token|secret|passw(or)?d|credential|api[-_]?key|private[-_]?key|cookie|authorization/i;

/** A call the cache applies to: the key it reads and writes, the rule TTL and the generation. */
export interface CachePlan {
  owner: string;
  connectionId: string;
  toolName: string;
  fingerprint: string;
  key: string;
  ttlSeconds: number;
  generation: number;
  /** The caller asked for a fresh read: skip the lookup, then refresh the entry. */
  fresh: boolean;
  /** When the plan was made (real clock), for the hit latency. */
  startedAt: number;
}

export interface CacheCall {
  principal: Principal;
  profile: ExposureProfile;
  connection: UpstreamConnection;
  tool: CatalogTool;
  argsDigest: string;
  fresh: boolean;
}

async function sha256Hex(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The plan for one governed call, or null when the cache does not apply (flag off, no current
 * rule, not a `read` tool, connection not `connected`, or a partition that cannot be determined).
 * A lookup failure is logged and bypasses: the call then simply goes upstream.
 */
export async function planCache(ctx: GatewayContext, call: CacheCall): Promise<CachePlan | null> {
  if (!ctx.config.gatewayResponseCacheEnabled) return null;
  const { principal, profile, connection, tool } = call;
  if (tool.risk !== 'read' || connection.status !== 'connected') return null;
  const owner = principal.subject;
  const startedAt = Date.now();
  let probe: Awaited<ReturnType<typeof probeCache>>;
  try {
    probe = await probeCache(ctx.db, owner, connection.id, tool.name);
  } catch (error) {
    logFailure('gateway.cache', 'cache_probe_failed', error, { connectionId: connection.id });
    return null;
  }
  if (!probe || probe.fingerprint !== tool.fingerprint) return null;
  // Uncertain partitions bypass: a credential-bearing connection whose credential cannot be
  // identified, or a stored profile without a revision.
  const credential =
    probe.credentialKeyId !== null && probe.credentialIv !== null
      ? `${probe.credentialKeyId}:${probe.credentialIv}`
      : connection.authType === 'none'
        ? 'none'
        : null;
  if (credential === null) return null;
  if (profile.id !== null && profile.updatedAt === null) return null;
  const tuple = [
    'agentkit-response-cache/v1',
    owner,
    principal.subject,
    principal.kind,
    principal.clientId,
    principal.grantId ?? null,
    principal.actors ?? null,
    principal.serviceOwner ? serviceOwnerLabel(principal.serviceOwner) : null,
    principal.enterprise ? enterpriseLabel(principal.enterprise) : null,
    profile.id ?? 'builtin',
    profile.updatedAt ?? null,
    connection.id,
    connection.negotiatedVersion,
    credential,
    ctx.config.environment,
    ctx.config.resourceUrl,
    tool.name,
    tool.fingerprint,
    call.argsDigest,
  ];
  let key: string;
  try {
    key = await sha256Hex(canonicalJson(tuple));
  } catch {
    return null;
  }
  return {
    owner,
    connectionId: connection.id,
    toolName: tool.name,
    fingerprint: tool.fingerprint,
    key,
    ttlSeconds: probe.ttlSeconds,
    generation: probe.generation,
    fresh: call.fresh,
    startedAt,
  };
}

/** A result served from the cache, with what the hit audit and counters record. */
export interface CacheHit {
  result: CallToolResult;
  ageSeconds: number;
  expiresAt: number;
}

/**
 * The stored result for `plan`, marked with its source, age and expiry, or null on a miss (also
 * for a fresh read, an entry that no longer opens, or a read failure, which is logged). A hit is
 * counted with the upstream latency it saved.
 */
export async function readCache(ctx: GatewayContext, plan: CachePlan): Promise<CacheHit | null> {
  if (plan.fresh) return null;
  const now = ctx.now();
  try {
    const entry = await readEntry(ctx.db, plan.owner, plan.key, now);
    if (!entry) return null;
    const opened = await ctx.vault.openData(
      JSON.parse(entry.sealed) as EncryptedCredential,
      { owner: plan.owner, connectionId: plan.connectionId },
      SEAL_PURPOSE,
    );
    if (!isRecord(opened) || opened.k !== plan.key || !isRecord(opened.r)) return null;
    const ageSeconds = Math.max(0, Math.floor((now - entry.storedAt) / 1000));
    const result = withCacheMeta(opened.r as CallToolResult, {
      source: 'cache',
      ageSeconds,
      storedAt: new Date(entry.storedAt).toISOString(),
      expiresAt: new Date(entry.expiresAt).toISOString(),
    });
    await ctx.db.batch([
      statsStatement(
        ctx.db,
        plan.owner,
        { hits: 1, hitMs: Date.now() - plan.startedAt, upstreamMsSaved: entry.upstreamMs },
        now,
      ),
    ]);
    return { result, ageSeconds, expiresAt: entry.expiresAt };
  } catch (error) {
    logFailure('gateway.cache', 'cache_read_failed', error, { connectionId: plan.connectionId });
    return null;
  }
}

/** What happened to an upstream result a rule applied to: stored, or why not. */
export type CacheOutcome =
  | 'stored'
  | 'not_stored'
  | 'error'
  | 'unsupported_shape'
  | 'non_text_content'
  | 'no_store'
  | 'too_large'
  | 'sensitive'
  | 'unavailable';

/**
 * Store an upstream result for `plan` when it is cacheable, and return it marked with
 * `source: "upstream"`. Counts the miss (or fresh bypass) and the upstream latency. Never throws: a
 * failure to store is logged and the result is returned as the upstream sent it, marked.
 */
export async function storeCache(
  ctx: GatewayContext,
  plan: CachePlan,
  result: CallToolResult,
  upstreamMs: number,
  secrets: readonly string[],
): Promise<{ result: CallToolResult; outcome: CacheOutcome }> {
  const now = ctx.now();
  const delta = plan.fresh ? { bypasses: 1, upstreamMs } : { misses: 1, upstreamMs };
  const maxBytes = Math.min(MAX_CACHE_ENTRY_BYTES, ctx.config.upstreamMaxResultBytes);
  const verdict = cacheable(result, maxBytes, secrets);
  let outcome: CacheOutcome = verdict.ok ? 'not_stored' : verdict.reason;
  let expiresAt: number | null = null;
  try {
    if (verdict.ok) {
      const ttlSeconds = Math.min(plan.ttlSeconds, verdict.maxAgeSeconds ?? plan.ttlSeconds);
      expiresAt = now + ttlSeconds * 1000;
      const sealed = await ctx.vault.sealData(
        { k: plan.key, r: verdict.stored },
        { owner: plan.owner, connectionId: plan.connectionId },
        SEAL_PURPOSE,
      );
      const stored = await storeEntry(
        ctx.db,
        plan.owner,
        {
          key: plan.key,
          connectionId: plan.connectionId,
          toolName: plan.toolName,
          fingerprint: plan.fingerprint,
          sealed: JSON.stringify(sealed),
          sizeBytes: verdict.bytes,
          upstreamMs,
          storedAt: now,
          expiresAt,
          generation: plan.generation,
        },
        delta,
        now,
      );
      outcome = stored ? 'stored' : 'not_stored';
    } else {
      await ctx.db.batch([statsStatement(ctx.db, plan.owner, delta, now)]);
    }
  } catch (error) {
    logFailure('gateway.cache', 'cache_store_failed', error, { connectionId: plan.connectionId });
    outcome = 'unavailable';
  }
  return {
    result: withCacheMeta(result, {
      source: 'upstream',
      stored: outcome === 'stored',
      ...(plan.fresh ? { fresh: true } : {}),
      ...(outcome === 'stored' && expiresAt !== null ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
    }),
    outcome,
  };
}

/**
 * Delete the owner's entries of one connection (or all, with `*`) and raise its purge generation,
 * so an in-flight read can no longer store a result from before. Throws on failure.
 */
export async function purgeCache(ctx: GatewayContext, owner: string, connectionId: string): Promise<void> {
  await ctx.db.batch(purgeStatements(ctx.db, owner, connectionId));
}

/** {@link purgeCache} for bookkeeping after a call: a failure is logged, never thrown. */
export async function purgeCacheQuietly(
  ctx: GatewayContext,
  owner: string,
  connectionId: string = ALL_CONNECTIONS,
): Promise<void> {
  try {
    await purgeCache(ctx, owner, connectionId);
  } catch (error) {
    logFailure('gateway.cache', 'cache_purge_failed', error, {
      connectionId: connectionId === ALL_CONNECTIONS ? null : connectionId,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The result with the gateway's own cache annotation, replacing any the upstream sent under that key. */
function withCacheMeta(result: CallToolResult, meta: Record<string, unknown>): CallToolResult {
  return { ...result, _meta: { ...(isRecord(result._meta) ? result._meta : {}), [CACHE_META_KEY]: meta } };
}

type Verdict =
  | { ok: true; stored: Record<string, unknown>; bytes: number; maxAgeSeconds?: number }
  | { ok: false; reason: Exclude<CacheOutcome, 'stored' | 'not_stored' | 'unavailable'> };

/** Whether one upstream result may be stored, and in what form (without the gateway's own annotation). */
export function cacheable(result: CallToolResult, maxBytes: number, secrets: readonly string[]): Verdict {
  if (result.isError) return { ok: false, reason: 'error' };
  const record = result as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!KNOWN_RESULT_KEYS.has(key)) return { ok: false, reason: 'unsupported_shape' };
  if (record.resultType !== undefined && record.resultType !== 'complete')
    return { ok: false, reason: 'unsupported_shape' };
  if (!Array.isArray(record.content)) return { ok: false, reason: 'unsupported_shape' };
  for (const item of record.content) {
    if (!isRecord(item) || item.type !== 'text' || typeof item.text !== 'string') {
      return { ok: false, reason: 'non_text_content' };
    }
  }
  if (record.structuredContent !== undefined && !isRecord(record.structuredContent)) {
    return { ok: false, reason: 'unsupported_shape' };
  }
  let maxAgeSeconds: number | undefined;
  if (record.ttlMs !== undefined) {
    if (typeof record.ttlMs !== 'number' || !Number.isFinite(record.ttlMs) || record.ttlMs < 1000) {
      return { ok: false, reason: 'no_store' };
    }
    maxAgeSeconds = Math.floor(record.ttlMs / 1000);
  }
  const meta = isRecord(record._meta) ? { ...record._meta } : undefined;
  if (record._meta !== undefined && !meta) return { ok: false, reason: 'unsupported_shape' };
  if (meta) {
    delete meta[CACHE_META_KEY];
    const control = meta[CACHE_CONTROL_META_KEY];
    if (control !== undefined) {
      const maxAge = parseCacheControl(control);
      if (maxAge === 0) return { ok: false, reason: 'no_store' };
      if (maxAge !== undefined) maxAgeSeconds = Math.min(maxAgeSeconds ?? maxAge, maxAge);
    }
  }
  const stored: Record<string, unknown> = { ...record, ...(meta ? { _meta: meta } : {}) };
  let json: string;
  try {
    json = JSON.stringify(stored);
  } catch {
    return { ok: false, reason: 'unsupported_shape' };
  }
  const bytes = new TextEncoder().encode(json).byteLength;
  if (bytes > maxBytes) return { ok: false, reason: 'too_large' };
  if (looksSensitive(stored, secrets)) return { ok: false, reason: 'sensitive' };
  return { ok: true, stored, bytes, ...(maxAgeSeconds === undefined ? {} : { maxAgeSeconds }) };
}

/**
 * The max-age (seconds) an upstream `Cache-Control`-style directive allows: 0 for `no-store`,
 * `no-cache` or anything that is not a string (an unreadable restriction keeps the result out),
 * the smallest `max-age` when given, undefined when it restricts nothing.
 */
export function parseCacheControl(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 256) return 0;
  let maxAge: number | undefined;
  for (const raw of value.split(',')) {
    const directive = raw.trim().toLowerCase();
    if (directive === 'no-store' || directive === 'no-cache') return 0;
    const match = /^max-age\s*=\s*"?(\d{1,9})"?$/.exec(directive);
    if (match) maxAge = Math.min(maxAge ?? Number.POSITIVE_INFINITY, Number(match[1]));
    else if (directive.startsWith('max-age')) return 0;
  }
  return maxAge;
}

/**
 * True when the result carries what looks like a credential: a key named like one, the
 * connection's own stored credential values, bearer or basic credentials, JWT-shaped tokens, or
 * URLs with userinfo or a query (the same scrubber the audit payloads use). Pattern based, so it
 * narrows what is stored rather than proving a result harmless; the entry is sealed either way.
 */
function looksSensitive(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === 'string') return scrubCredentialText(value, secrets) !== value;
  if (Array.isArray(value)) return value.some((item) => looksSensitive(item, secrets));
  if (isRecord(value)) {
    return Object.entries(value).some(
      ([key, item]) => SENSITIVE_KEY.test(key) || looksSensitive(key, secrets) || looksSensitive(item, secrets),
    );
  }
  return false;
}
