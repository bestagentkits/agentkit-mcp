import * as z from 'zod/v4';
import { type AuditSink, AuditWriteError, durableCommit } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import type { GatewayConfig } from '../config.js';
import { readBoundedText } from '../net/bounded-body.js';
import type { SqlDatabase } from '../store/sql.js';
import { readOpenCodeGoUsage } from '../subscriptions/opencode-go.js';
import { createCredentialVault, parseKeyring } from '../upstream/credential-vault.js';
import { ChatGPTDevice, chatGPTAccess, pollChatGPT, startChatGPT } from './chatgpt-oauth.js';
import { type ModelPreset, SWARM_CHATGPT_PRESET, SWARM_MODEL_PRESET, SWARM_OPENCODE_PRESET } from './limits.js';
import { createSwarmStore } from './store.js';

const keyProvider = z.enum(['deepseek', 'opencode-go']);
const chatgpt = z.literal('openai-codex');
const provider = z.enum([...keyProvider.options, chatgpt.value]);
const choice = z.enum([...provider.options, 'default']);
const key = z
  .string()
  .min(8)
  .max(2048)
  .regex(/^[!-~]+$/);
export const ProviderBody = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('save'), provider: keyProvider, apiKey: key }),
  z.strictObject({ action: z.literal('select'), provider: choice }),
  z.strictObject({ action: z.literal('test'), provider: keyProvider }),
  z.strictObject({ action: z.literal('remove'), provider }),
  z.strictObject({ action: z.literal('connect'), provider: chatgpt }),
  z.strictObject({ action: z.literal('poll'), provider: chatgpt, loginId: z.uuid() }),
  z.strictObject({ action: z.literal('cancel'), provider: chatgpt, loginId: z.uuid() }),
]);
export const SwarmProviders = z.object({
  selected: choice,
  openCodeAllowed: z
    .boolean()
    .describe('Whether the gateway default uses the operator’s OpenCode Go key for this owner.'),
  deepseek: z.boolean(),
  openCodeGo: z.boolean(),
  chatgpt: z.boolean(),
  device: ChatGPTDevice.optional().describe(
    'Only while connecting or polling. Enter userCode at https://auth.openai.com/codex/device and poll after intervalMs.',
  ),
});

type Provider = z.infer<typeof provider>;
interface Entry {
  id: string;
  provider: Provider;
  selected: number;
}
interface Sealed extends Entry {
  key_id: string;
  iv: string;
  ciphertext: string;
}

const purpose = (name: string) => `swarm-model-${name}`;
async function vault(config: GatewayConfig) {
  return createCredentialVault(await parseKeyring(config.dataEncryptionKeys, config.dataEncryptionKeyId));
}

async function stored(db: SqlDatabase, owner: string, name: Provider) {
  return db
    .prepare('SELECT * FROM swarm_model_credentials WHERE owner = ? AND provider = ?')
    .bind(owner, name)
    .first<Sealed>();
}

async function unseal(config: GatewayConfig, owner: string, row: Sealed) {
  const value = await (await vault(config)).openData(
    { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext },
    { owner, connectionId: row.id },
    purpose(row.provider),
  );
  return key.parse(value);
}

export async function providerSettings(db: SqlDatabase, config: GatewayConfig, owner: string) {
  const { results } = await db
    .prepare('SELECT provider, selected FROM swarm_model_credentials WHERE owner = ?')
    .bind(owner)
    .all<Pick<Entry, 'selected' | 'provider'>>();
  return {
    selected: results.find((row) => row.selected)?.provider ?? 'default',
    openCodeAllowed: owner === config.swarmOpenCodeOwner,
    deepseek: results.some((row) => row.provider === 'deepseek'),
    openCodeGo: results.some((row) => row.provider === 'opencode-go'),
    chatgpt: results.some((row) => row.provider === 'openai-codex'),
  };
}

/** Run terms carry only an opaque reference. Rotation invalidates it even for queued work. */
export async function personalPreset(db: SqlDatabase, owner: string): Promise<ModelPreset | undefined> {
  const row = await db
    .prepare('SELECT id, provider FROM swarm_model_credentials WHERE owner = ? AND selected = 1')
    .bind(owner)
    .first<Entry>();
  if (!row) return undefined;
  const base = {
    deepseek: SWARM_MODEL_PRESET,
    'opencode-go': SWARM_OPENCODE_PRESET,
    'openai-codex': SWARM_CHATGPT_PRESET,
  }[row.provider];
  return { ...base, model: { ...base.model, credentialId: row.id } };
}

/** Internal service binding only. Never accept a key reference without the live owner's exact run. */
export async function swarmModelCredential(
  db: SqlDatabase,
  config: GatewayConfig,
  request: { owner: string; runId: string; credentialId: string; provider: string },
): Promise<{ apiKey: string } | null> {
  const { owner, runId, credentialId } = request;
  const name = provider.safeParse(request.provider);
  if (!name.success) return null;
  try {
    const run = await createSwarmStore(db).run({ owner }, runId);
    if (
      !run ||
      (run.phase !== 'running' && run.phase !== 'starting') ||
      run.ending ||
      run.submittedAt === null ||
      run.deadlineAt <= Date.now() ||
      run.request.model.provider !== name.data ||
      run.request.model.credentialId !== credentialId
    )
      return null;
    const row = await stored(db, owner, name.data);
    if (row?.id !== credentialId || !row) return null;
    const apiKey =
      name.data === 'openai-codex'
        ? await chatGPTAccess(db, await vault(config), owner, row)
        : await unseal(config, owner, row);
    return apiKey ? { apiKey } : null;
  } catch {
    return null;
  }
}

/** Non-generating requests to provider-owned HTTPS endpoints only. Never relay upstream errors. */
async function verify(name: z.infer<typeof keyProvider>, apiKey: string) {
  try {
    if (name === 'opencode-go') return (await readOpenCodeGoUsage(fetch, apiKey, Date.now)).ok;
    const response = await fetch('https://api.deepseek.com/models', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return false;
    }
    const body: unknown = JSON.parse(await readBoundedText(response, 64 * 1024));
    return z.object({ data: z.array(z.object({ id: z.string().min(1) })).min(1) }).safeParse(body).success;
  } catch {
    return false;
  }
}

export async function changeProvider(
  db: SqlDatabase,
  config: GatewayConfig,
  audit: AuditSink,
  principal: Principal,
  body: z.infer<typeof ProviderBody>,
) {
  const { action, provider: name } = body;
  const owner = principal.subject;
  const event = { action: `swarm.provider.${action}`, target: name };
  const deny = async (status: 400 | 403 | 502 | 503, message: string) => {
    await audit.record(principal, { ...event, outcome: 'denied' });
    return { status, message };
  };
  const commit = durableCommit(db, audit, principal, { ...event, outcome: 'success' });
  if (body.action === 'connect' || body.action === 'poll') {
    if (!config.dataEncryptionKeys) return deny(503, 'Credential encryption is unavailable.');
    try {
      const store = await vault(config);
      const result =
        body.action === 'connect'
          ? await startChatGPT(db, store, owner, commit)
          : await pollChatGPT(db, store, owner, body.loginId, commit);
      if (result && 'status' in result) return deny(result.status, result.message);
      return result;
    } catch (error) {
      if (error instanceof AuditWriteError) throw error;
      return deny(
        502,
        'Could not connect ChatGPT. Check device code login in ChatGPT security settings and try again.',
      );
    }
  }
  if (body.action === 'cancel') {
    await commit([db.prepare('DELETE FROM swarm_chatgpt_logins WHERE owner = ? AND id = ?').bind(owner, body.loginId)]);
    return null;
  }
  const reset = db
    .prepare('UPDATE swarm_model_credentials SET selected = 0 WHERE owner = ? AND selected = 1')
    .bind(owner);
  if (action === 'remove') {
    await commit([
      db.prepare('DELETE FROM swarm_model_credentials WHERE owner = ? AND provider = ?').bind(owner, name),
      ...(name === 'openai-codex' ? [db.prepare('DELETE FROM swarm_chatgpt_logins WHERE owner = ?').bind(owner)] : []),
    ]);
  } else if (name === 'default') {
    await commit([reset]);
  } else {
    const row = await stored(db, owner, name);
    if (!row && action !== 'save')
      return deny(400, name === 'openai-codex' ? 'Connect ChatGPT first.' : 'Save a key first.');
    if (action === 'select') {
      await commit([
        db
          .prepare(
            'UPDATE swarm_model_credentials SET selected = 0 WHERE owner = ? AND EXISTS (SELECT 1 FROM swarm_model_credentials WHERE owner = ? AND provider = ?)',
          )
          .bind(owner, owner, name),
        db
          .prepare('UPDATE swarm_model_credentials SET selected = 1 WHERE owner = ? AND provider = ?')
          .bind(owner, name),
      ]);
    } else {
      if (!config.dataEncryptionKeys) return deny(503, 'Credential encryption is unavailable.');
      const apiKey = body.action === 'save' ? body.apiKey : row && (await unseal(config, owner, row).catch(() => null));
      if (!apiKey) return deny(503, 'Cannot open this key. Replace it or contact your operator.');
      if (!(await verify(body.provider, apiKey))) return deny(502, 'Could not verify this key with the provider.');
      if (action === 'test') {
        await audit.record(principal, { ...event, outcome: 'success' });
      } else {
        const id = crypto.randomUUID();
        const sealed = await (await vault(config)).sealData(apiKey, { owner, connectionId: id }, purpose(name));
        await commit([
          reset,
          db
            .prepare(`INSERT INTO swarm_model_credentials (owner,provider,id,key_id,iv,ciphertext,selected)
          VALUES (?,?,?,?,?,?,1) ON CONFLICT(owner,provider) DO UPDATE SET
          id=excluded.id,key_id=excluded.key_id,iv=excluded.iv,ciphertext=excluded.ciphertext,selected=1`)
            .bind(owner, name, id, sealed.keyId, sealed.iv, sealed.ciphertext),
        ]);
      }
    }
  }
  return null;
}
