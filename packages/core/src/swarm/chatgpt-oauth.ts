import { decodeJwt } from 'jose';
import * as z from 'zod/v4';
import { readBoundedText } from '../net/bounded-body.js';
import { batchChanges, type ChangeCommit, type SqlDatabase } from '../store/sql.js';
import type { CredentialVault } from '../upstream/credential-vault.js';

// The public client, device endpoints and exchange used by Pi's openai-codex OAuth adapter.
// Its CLI callback server and long-lived poll loop cannot run in a gateway request.
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const AUTH = 'https://auth.openai.com';
const PENDING = 'swarm-chatgpt-login';
const GRANT = 'swarm-model-openai-codex';
const OPAQUE = z
  .string()
  .min(1)
  .max(32_768)
  .regex(/^[!-~]+$/);
const deviceCode = z.object({ device_auth_id: OPAQUE, user_code: z.string().regex(/^[A-Za-z0-9-]{4,32}$/) });
const credentials = z.object({ access: OPAQUE, refresh: OPAQUE, expires: z.number().int() });
const expired = { status: 400, message: 'This ChatGPT sign-in expired or was cancelled. Start again.' } as const;

interface Sealed {
  id: string;
  key_id: string;
  iv: string;
  ciphertext: string;
}
interface Login extends Sealed {
  expires_at: number;
  interval_ms: number;
  poll_at: number;
}

export const ChatGPTDevice = z.object({
  loginId: z.uuid(),
  userCode: deviceCode.shape.user_code,
  expiresAt: z.number().int(),
  intervalMs: z.number().int().positive(),
});

async function post(path: string, body: URLSearchParams | Record<string, string>) {
  const form = body instanceof URLSearchParams;
  const response = await fetch(AUTH + path, {
    method: 'POST',
    headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: form ? body : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(7500),
  });
  const text = await readBoundedText(response, 96 * 1024);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Pending device authorizations may return a bare 403 or 404.
  }
  return { ok: response.ok, status: response.status, data };
}

async function tokens(fields: Record<string, string>) {
  const result = await post('/oauth/token', new URLSearchParams({ client_id: CLIENT_ID, ...fields }));
  if (!result.ok) throw new Error('ChatGPT authorization failed');
  const value = z
    .object({
      access_token: OPAQUE,
      refresh_token: OPAQUE,
      expires_in: z.number().int().positive().max(31_536_000),
    })
    .parse(result.data);
  // Pi requires this claim for the ChatGPT-Account-Id header. Never use it to establish gateway identity.
  z.object({ 'https://api.openai.com/auth': z.object({ chatgpt_account_id: OPAQUE }) }).parse(
    decodeJwt(value.access_token),
  );
  return { access: value.access_token, refresh: value.refresh_token, expires: Date.now() + value.expires_in * 1000 };
}

async function open(vault: CredentialVault, owner: string, row: Sealed, purpose: string) {
  return vault.openData(
    { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext },
    { owner, connectionId: row.id },
    purpose,
  );
}

export async function startChatGPT(db: SqlDatabase, vault: CredentialVault, owner: string, commit: ChangeCommit) {
  const result = await post('/api/accounts/deviceauth/usercode', { client_id: CLIENT_ID });
  if (!result.ok) throw new Error('ChatGPT sign-in unavailable');
  const { interval, ...device } = deviceCode
    .extend({
      interval: z
        .union([z.number(), z.string().regex(/^\d+$/)])
        .transform(Number)
        .pipe(z.number().min(0).max(900)),
    })
    .parse(result.data);
  const loginId = crypto.randomUUID();
  const sealed = await vault.sealData(device, { owner, connectionId: loginId }, PENDING);
  const intervalMs = Math.max(5000, Math.ceil(interval * 1000));
  const now = Date.now();
  const expiresAt = now + 15 * 60_000;
  await commit([
    db.prepare('DELETE FROM swarm_chatgpt_logins WHERE expires_at <= ?').bind(now),
    db
      .prepare(`INSERT OR REPLACE INTO swarm_chatgpt_logins
      (owner,id,key_id,iv,ciphertext,interval_ms,poll_at,expires_at) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(owner, loginId, sealed.keyId, sealed.iv, sealed.ciphertext, intervalMs, now + intervalMs, expiresAt),
  ]);
  return { device: { loginId, userCode: device.user_code, intervalMs, expiresAt } };
}

/** One exchange at a time across tabs and isolates. A cancelled or superseded login cannot commit. */
export async function pollChatGPT(
  db: SqlDatabase,
  vault: CredentialVault,
  owner: string,
  loginId: string,
  commit: ChangeCommit,
) {
  const now = Date.now();
  const row = await db
    .prepare('SELECT * FROM swarm_chatgpt_logins WHERE owner = ? AND id = ? AND expires_at > ?')
    .bind(owner, loginId, now)
    .first<Login>();
  if (!row) return expired;
  const device = deviceCode.parse(await open(vault, owner, row, PENDING));
  const pending = (intervalMs: number) => ({
    device: { loginId, userCode: device.user_code, intervalMs, expiresAt: row.expires_at },
  });
  if (row.poll_at > now) return pending(row.poll_at - now);
  const lease = now + 20_000;
  const claimed = await db
    .prepare(`UPDATE swarm_chatgpt_logins SET poll_at = ?
    WHERE owner = ? AND id = ? AND poll_at <= ? AND expires_at > ?`)
    .bind(lease, owner, loginId, now, now)
    .run();
  if (!claimed.meta.changes) return pending(row.interval_ms);
  const result = await post('/api/accounts/deviceauth/token', device);
  if (!result.ok) {
    const error = z.object({ error: z.union([z.string(), z.object({ code: z.string() })]) }).safeParse(result.data);
    const value = error.data?.error;
    const code = typeof value === 'string' ? value : value?.code;
    if (
      result.status !== 403 &&
      result.status !== 404 &&
      code !== 'deviceauth_authorization_pending' &&
      code !== 'slow_down'
    )
      throw new Error('ChatGPT sign-in refused');
    const interval = row.interval_ms + (code === 'slow_down' ? 5000 : 0);
    await db
      .prepare(
        'UPDATE swarm_chatgpt_logins SET interval_ms = ?, poll_at = ? WHERE owner = ? AND id = ? AND poll_at = ?',
      )
      .bind(interval, Date.now() + interval, owner, loginId, lease)
      .run();
    return pending(interval);
  }
  const exchange = z.object({ authorization_code: OPAQUE, code_verifier: OPAQUE }).parse(result.data);
  const grant = await tokens({
    grant_type: 'authorization_code',
    code: exchange.authorization_code,
    code_verifier: exchange.code_verifier,
    redirect_uri: `${AUTH}/deviceauth/callback`,
  });
  const id = crypto.randomUUID();
  const sealed = await vault.sealData(grant, { owner, connectionId: id }, GRANT);
  const guard = {
    sql: 'EXISTS (SELECT 1 FROM swarm_chatgpt_logins WHERE owner = ? AND id = ? AND poll_at = ? AND expires_at > ?)',
    params: [owner, loginId, lease, Date.now()],
  };
  const applied = (results: readonly unknown[]) => batchChanges(results[1]) === 1;
  const results = await commit(
    [
      db
        .prepare(`UPDATE swarm_model_credentials SET selected = 0 WHERE owner = ? AND selected = 1 AND ${guard.sql}`)
        .bind(owner, ...guard.params),
      db
        .prepare(`INSERT INTO swarm_model_credentials (owner,provider,id,key_id,iv,ciphertext,selected)
      SELECT ?,'openai-codex',?,?,?,?,1 WHERE ${guard.sql}
      ON CONFLICT(owner,provider) DO UPDATE SET id=excluded.id,key_id=excluded.key_id,
        iv=excluded.iv,ciphertext=excluded.ciphertext,selected=1,refresh_lease_until=NULL`)
        .bind(owner, id, sealed.keyId, sealed.iv, sealed.ciphertext, ...guard.params),
      db
        .prepare('DELETE FROM swarm_chatgpt_logins WHERE owner = ? AND id = ? AND poll_at = ?')
        .bind(owner, loginId, lease),
    ],
    { guard, before: true, applied },
  );
  return applied(results) ? null : expired;
}

/** Refresh in the gateway only. A lease serializes rotating refresh tokens across concurrent agents. */
export async function chatGPTAccess(db: SqlDatabase, vault: CredentialVault, owner: string, row: Sealed) {
  const grant = credentials.parse(await open(vault, owner, row, GRANT));
  const now = Date.now();
  if (grant.expires > now + 60_000) return grant.access;
  const lease = now + 15_000;
  const claimed = await db
    .prepare(`UPDATE swarm_model_credentials SET refresh_lease_until = ?
    WHERE owner = ? AND provider = 'openai-codex' AND id = ? AND iv = ?
      AND (refresh_lease_until IS NULL OR refresh_lease_until <= ?)`)
    .bind(lease, owner, row.id, row.iv, now)
    .run();
  if (!claimed.meta.changes) {
    // The runtime allows ten seconds for credential resolution. Wait only for this generation.
    for (let n = 0; n < 12; n++) {
      const current = await db
        .prepare(`SELECT * FROM swarm_model_credentials
        WHERE owner = ? AND provider = 'openai-codex' AND id = ?`)
        .bind(owner, row.id)
        .first<Sealed & { refresh_lease_until: number | null }>();
      if (!current) return null;
      if (current.iv !== row.iv) {
        const updated = credentials.parse(await open(vault, owner, current, GRANT));
        return updated.expires > Date.now() ? updated.access : null;
      }
      if (!current.refresh_lease_until) return null;
      await new Promise((resolve) => setTimeout(resolve, Math.min(100 * 2 ** n, 1000)));
    }
    return null;
  }
  try {
    const updated = await tokens({ grant_type: 'refresh_token', refresh_token: grant.refresh });
    const sealed = await vault.sealData(updated, { owner, connectionId: row.id }, GRANT);
    const saved = await db
      .prepare(`UPDATE swarm_model_credentials SET key_id=?,iv=?,ciphertext=?,refresh_lease_until=NULL
      WHERE owner=? AND provider='openai-codex' AND id=? AND iv=? AND refresh_lease_until=?`)
      .bind(sealed.keyId, sealed.iv, sealed.ciphertext, owner, row.id, row.iv, lease)
      .run();
    return saved.meta.changes === 1 ? updated.access : null;
  } catch {
    await db
      .prepare(
        'UPDATE swarm_model_credentials SET refresh_lease_until=NULL WHERE owner=? AND id=? AND refresh_lease_until=?',
      )
      .bind(owner, row.id, lease)
      .run();
    return null;
  }
}
