import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/verifier.js';
import { logFailure } from '../../observability/log-line.js';
import { batchChanges, type SqlDatabase } from '../../store/sql.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import type { GatewayContext } from './context.js';
import { MAX_KEPT_RESULT_BYTES } from './held-call.js';
import { DAY_MS, MINUTE_MS } from './limits.js';
import { pause } from './pause.js';

/**
 * Repeating a call that writes, safely (ADR 0057). A caller names the call with a key of its own; the
 * gateway sends it once per key and gives the first answer to every repeat. One row per owner,
 * client and key: claimed just before the call is sent, then holding its answer, sealed.
 */

/** How long a key is remembered. */
export const CALL_KEY_TTL_MS = DAY_MS;
/** A call claimed longer ago than any call may take was lost with its runtime. */
export const CALL_LOST_AFTER_MS = 10 * MINUTE_MS;
/** Expired keys (of any owner) one claim clears. */
const CLEAR_BATCH = 20;
/** Longest a repeat waits for the first call to finish, and between looks. */
const REPEAT_WAIT_MS = 15_000;
const REPEAT_POLL_MS = 1_000;

const PURPOSE = 'gateway.call_key_result';
const BINDING = 'call-key';

/** `_meta` key of an answer given to a repeat: when the call was sent. */
export { SENT_AT_KEY } from './held-call.js';

/** The call a key stands for. */
export interface KeyedCall {
  owner: string;
  clientId: string;
  /** SHA-256 of the caller's key, which may hold anything. */
  key: string;
  connectionId: string;
  tool: string;
  /** Digest of the arguments and controls, without the key. */
  argsDigest: string;
  /** The upstream is given a key too, so sending the call again under it applies it once. */
  upstreamKey: boolean;
}

export type Earlier =
  /** Never sent under this key, or sent to an upstream that takes a key and safe to send again. */
  | { state: 'free' }
  | { state: 'conflict' }
  | { state: 'running' }
  | { state: 'unknown' }
  | { state: 'done'; result: CallToolResult; upstream: boolean; sentAt: number };

interface Row {
  connection_id: string;
  tool_name: string;
  args_digest: string;
  state: 'sent' | 'done' | 'unknown';
  result_sealed: string | null;
  sent_at: number;
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export async function keyDigest(key: string): Promise<string> {
  return hex(await sha256(key));
}

/** The digest an approval and a kept answer bind: the call's own, and the key it is made under. */
export async function keyedDigest(argsDigest: string, key: string): Promise<string> {
  return `sha256:${hex(await sha256(`call-key\n${argsDigest}\n${key}`))}`;
}

/** An input property that takes an idempotency key: `Idempotency-Key`, `idempotencyKey`, `idempotency_key`. */
export function upstreamKeyProperty(inputSchema: unknown): string | undefined {
  const properties = (inputSchema as { properties?: unknown } | null)?.properties;
  if (typeof properties !== 'object' || properties === null) return undefined;
  return Object.entries(properties).find(
    ([name, schema]) =>
      name.toLowerCase().replace(/[-_]/g, '') === 'idempotencykey' &&
      (schema as { type?: unknown } | null)?.type === 'string',
  )?.[0];
}

/**
 * The key given to the upstream: derived, so two clients that both count from 1 never share one there,
 * and shaped like a UUID, which every API that takes a key accepts.
 */
export async function upstreamKeyOf(principal: Principal, connectionId: string, tool: string, key: string) {
  const id = hex(
    await sha256(JSON.stringify(['upstream-key', principal.subject, principal.clientId, connectionId, tool, key])),
  );
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-5${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`;
}

/** What became of an earlier call under this key; waits a little for one still running. */
export async function earlierCall(ctx: GatewayContext, call: KeyedCall, signal: AbortSignal): Promise<Earlier> {
  for (let waited = 0; ; waited += REPEAT_POLL_MS) {
    const now = ctx.now();
    const row = await ctx.db
      .prepare(
        `SELECT connection_id, tool_name, args_digest, state, result_sealed, sent_at FROM call_keys
         WHERE owner = ? AND client_id = ? AND key_digest = ? AND expires_at > ?`,
      )
      .bind(call.owner, call.clientId, call.key, now)
      .first<Row>();
    if (!row) return { state: 'free' };
    if (row.connection_id !== call.connectionId || row.tool_name !== call.tool || row.args_digest !== call.argsDigest) {
      return { state: 'conflict' };
    }
    if (row.state === 'done') {
      const kept = row.result_sealed === null ? null : await openResult(ctx, call, row.result_sealed);
      return kept ? { state: 'done', ...kept, sentAt: row.sent_at } : { state: 'unknown' };
    }
    const lost = row.state === 'unknown' || now - row.sent_at >= CALL_LOST_AFTER_MS;
    if (lost) return { state: call.upstreamKey ? 'free' : 'unknown' };
    if (waited >= REPEAT_WAIT_MS || signal.aborted) return { state: 'running' };
    await pause(REPEAT_POLL_MS, ctx.sleep, signal);
  }
}

/**
 * Take the key for a call about to be sent; false when another request took it since
 * {@link earlierCall}. A lost call is taken over only when the upstream takes a key.
 */
export async function claimKey(db: SqlDatabase, call: KeyedCall, now: number): Promise<boolean> {
  const [, claimed] = await db.batch([
    // No held answer outlives its key by more than the time to the deployment's next keyed call.
    db
      .prepare('DELETE FROM call_keys WHERE rowid IN (SELECT rowid FROM call_keys WHERE expires_at <= ? LIMIT ?)')
      .bind(now, CLEAR_BATCH),
    db
      .prepare(
        `INSERT INTO call_keys (owner, client_id, key_digest, connection_id, tool_name, args_digest, state, sent_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'sent', ?, ?)
         ON CONFLICT (owner, client_id, key_digest) DO UPDATE SET connection_id = excluded.connection_id,
           tool_name = excluded.tool_name, args_digest = excluded.args_digest, state = 'sent', result_sealed = NULL,
           sent_at = excluded.sent_at, expires_at = excluded.expires_at
         WHERE call_keys.expires_at <= excluded.sent_at
           OR (? = 1 AND call_keys.connection_id = excluded.connection_id AND call_keys.tool_name = excluded.tool_name
               AND call_keys.args_digest = excluded.args_digest
               AND (call_keys.state = 'unknown' OR (call_keys.state = 'sent' AND call_keys.sent_at <= ?)))`,
      )
      .bind(
        call.owner,
        call.clientId,
        call.key,
        call.connectionId,
        call.tool,
        call.argsDigest,
        now,
        now + CALL_KEY_TTL_MS,
        call.upstreamKey ? 1 : 0,
        now - CALL_LOST_AFTER_MS,
      ),
  ]);
  return batchChanges(claimed) > 0;
}

/** How a keyed call ended: its answer to keep, nothing that needs keeping, or nobody knows. */
export type Ending = { kept: CallToolResult; upstream: boolean } | 'not_applied' | 'unknown';

/**
 * Settle the claim taken at `sentAt`. Best effort: the caller has its answer either way, and a claim
 * left as it is counts as lost later, which never sends the call again on its own.
 */
export async function settleKey(ctx: GatewayContext, call: KeyedCall, sentAt: number, ending: Ending): Promise<void> {
  const mine = "owner = ? AND client_id = ? AND key_digest = ? AND sent_at = ? AND state = 'sent'";
  const params = [call.owner, call.clientId, call.key, sentAt];
  try {
    if (ending === 'not_applied') {
      await ctx.db
        .prepare(`DELETE FROM call_keys WHERE ${mine}`)
        .bind(...params)
        .run();
      return;
    }
    const sealed = ending === 'unknown' ? null : await sealResult(ctx, call, ending.kept, ending.upstream);
    await ctx.db
      .prepare(`UPDATE call_keys SET state = ?, result_sealed = ? WHERE ${mine}`)
      .bind(ending === 'unknown' ? 'unknown' : 'done', sealed, ...params)
      .run();
  } catch (error) {
    logFailure('gateway.tool', 'call_key_not_settled', error, { connectionId: call.connectionId });
  }
}

interface KeptResult {
  v: 1;
  /** The key it answers, so a stored answer never opens as another call's. */
  key: string;
  clientId: string;
  upstream: boolean;
  result: CallToolResult;
}

async function sealResult(ctx: GatewayContext, call: KeyedCall, result: CallToolResult, upstream: boolean) {
  const tooLarge = new TextEncoder().encode(JSON.stringify(result)).byteLength > MAX_KEPT_RESULT_BYTES;
  const kept: KeptResult = {
    v: 1,
    key: call.key,
    clientId: call.clientId,
    upstream: upstream && !tooLarge,
    result: tooLarge
      ? jsonResult({
          status: 'already_done',
          message: `This call already ran under this idempotencyKey. Its answer is over ${MAX_KEPT_RESULT_BYTES} bytes and was not kept; read its effect with another call.`,
        })
      : result,
  };
  return JSON.stringify(await ctx.vault.sealData(kept, { owner: call.owner, connectionId: BINDING }, PURPOSE));
}

async function openResult(ctx: GatewayContext, call: KeyedCall, sealed: string) {
  try {
    const kept = (await ctx.vault.openData(
      JSON.parse(sealed) as EncryptedCredential,
      { owner: call.owner, connectionId: BINDING },
      PURPOSE,
    )) as Partial<KeptResult> | null;
    if (kept?.v !== 1 || kept.key !== call.key || kept.clientId !== call.clientId || !kept.result) return null;
    return { result: kept.result, upstream: kept.upstream === true };
  } catch {
    return null;
  }
}

/** The refusals of a repeat that gets no earlier answer. */
export const KEY_CONFLICT = () =>
  toolError(
    'idempotency_conflict',
    'This idempotencyKey was already used for a different call',
    'Use a new idempotencyKey for a new call, or repeat the first call exactly.',
  );

export const KEY_RUNNING = () =>
  toolError(
    'call_in_progress',
    'The first call under this idempotencyKey is still running; it was not sent again',
    'Repeat the same call with the same idempotencyKey in a few seconds for its answer.',
    { retryable: true, retryAfterSeconds: 5 },
  );

/** What to do when nobody knows whether a write took effect, and the upstream takes no key. */
export const NO_UPSTREAM_KEY_HINT =
  'This upstream takes no idempotency key, so the gateway cannot tell and does not send the call again under this one. ' +
  'Check whether its effect happened; if it did not, repeat the call with a new idempotencyKey.';

export const UPSTREAM_KEY_HINT =
  'Repeat the exact call with the same idempotencyKey: the upstream is given the same key again, so the call takes effect once.';

export const KEY_UNKNOWN = () =>
  toolError(
    'outcome_unknown',
    'The first call under this idempotencyKey was sent, but its answer never arrived',
    NO_UPSTREAM_KEY_HINT,
    { outcome: 'unknown', retryable: false },
  );
