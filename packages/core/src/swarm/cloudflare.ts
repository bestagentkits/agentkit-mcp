import { createRuntimeClient, type SwarmRuntime } from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { type AuditSink, durableCommit } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import type { GatewayConfig } from '../config.js';
import { readBoundedText } from '../net/bounded-body.js';
import { batchChanges, type SqlDatabase } from '../store/sql.js';
import { createCredentialVault, parseKeyring } from '../upstream/credential-vault.js';

const credentials = z.strictObject({
  accountId: z.string().regex(/^[a-f0-9]{32}$/i),
  apiToken: z
    .string()
    .min(8)
    .max(2048)
    .regex(/^[!-~]+$/),
  runtimeKey: z
    .string()
    .min(32)
    .max(512)
    .regex(/^[!-~]+$/)
    .optional(),
});
export const CloudflareBody = z.discriminatedUnion('action', [
  credentials.extend({ action: z.literal('save') }),
  z.strictObject({ action: z.literal('test') }),
  z.strictObject({ action: z.literal('remove') }),
]);
export const CloudflareView = z.object({
  connected: z.boolean(),
  accountSuffix: z.string().optional(),
  runtime: z.string().optional(),
  sandbox: z.string().optional(),
  checkedAt: z.number().optional(),
  active: z.boolean().optional(),
});
const label = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
const saved = credentials.extend({ runtime: label, sandbox: label, subdomain: label.optional() });
type Saved = z.infer<typeof saved>;
interface Row {
  id: string;
  key_id: string;
  iv: string;
  ciphertext: string;
  checked_at: number;
}
const purpose = 'swarm-cloudflare';
async function vault(config: GatewayConfig) {
  return createCredentialVault(await parseKeyring(config.dataEncryptionKeys, config.dataEncryptionKeyId));
}
async function open(config: GatewayConfig, owner: string, row: Row) {
  return saved.parse(
    await (await vault(config)).openData(
      { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext },
      { owner, connectionId: row.id },
      purpose,
    ),
  );
}
async function read(db: SqlDatabase, owner: string, activeOnly = false) {
  return db
    .prepare(`SELECT * FROM swarm_cloudflare WHERE owner = ?${activeOnly ? ' AND active=1' : ''}`)
    .bind(owner)
    .first<Row>();
}
async function cloudflare(c: z.infer<typeof credentials>, path: string) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${c.accountId}/${path}`, {
    headers: { authorization: `Bearer ${c.apiToken}`, accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error('Cloudflare access denied');
  }
  const answer = z
    .object({ success: z.literal(true), result: z.unknown() })
    .parse(JSON.parse(await readBoundedText(r, 2 * 1024 * 1024)));
  return answer.result;
}
const namespace = z.object({ script: z.string().optional(), class: z.string().optional(), id: z.string() });
const app = z.object({ durable_objects: z.object({ namespace_id: z.string().optional() }).nullish() });
const settings = z.object({
  bindings: z.array(
    z.object({ name: z.string(), type: z.string(), service: z.string().optional(), entrypoint: z.string().optional() }),
  ),
});
async function subdomain(c: z.infer<typeof credentials>) {
  return z.object({ subdomain: label }).parse(await cloudflare(c, 'workers/subdomain')).subdomain;
}
/** Derive the host from the account, never a browser URL. The management token goes only to Cloudflare. */
function client(c: Saved) {
  if (!c.subdomain || !c.runtimeKey) throw new Error('No paired runtime');
  return createRuntimeClient({
    url: `https://${c.runtime}.${c.subdomain}.workers.dev`,
    key: c.runtimeKey,
    fetch: async (request) => {
      if ((await subdomain(c)) !== c.subdomain) throw new Error('The account URL changed');
      return fetch(request, { redirect: 'error' });
    },
  });
}

export async function discoverSwarm(c: z.infer<typeof credentials>): Promise<Saved> {
  const [objects, containers] = await Promise.all([
    cloudflare(c, 'workers/durable_objects/namespaces'),
    cloudflare(c, 'containers/applications'),
  ]);
  const spaces = z.array(namespace).parse(objects);
  const apps = z.array(app).parse(containers);
  const candidates = spaces.filter(
    (n) => n.class === 'SwarmRun' && n.script && spaces.some((a) => a.script === n.script && a.class === 'SwarmAgent'),
  );
  if (candidates.length !== 1) throw new Error('Expected one Swarm runtime');
  const runtime = label.parse(candidates[0]?.script);
  const { bindings } = settings.parse(await cloudflare(c, `workers/scripts/${runtime}/settings`));
  const sandbox = label.parse(
    bindings.find((b) => b.name === 'SANDBOX' && b.type === 'service' && b.entrypoint === 'SandboxService')?.service,
  );
  const target = spaces.find((n) => n.script === sandbox && n.class === 'SwarmSandbox');
  if (!target || !apps.some((a) => a.durable_objects?.namespace_id === target.id))
    throw new Error('Missing sandbox Container');
  const result = { ...c, runtime, sandbox, ...(c.runtimeKey && { subdomain: await subdomain(c) }) };
  if (c.runtimeKey) {
    const capability = await client(result).web?.();
    if (!capability?.ok || !capability.directModelConfigured) throw new Error('Dedicated runtime unavailable');
  }
  return result;
}

export async function cloudflareSettings(db: SqlDatabase, config: GatewayConfig, owner: string) {
  const row = await read(db, owner);
  if (!row) return { connected: false };
  const c = await open(config, owner, row);
  return {
    connected: true,
    accountSuffix: c.accountId.slice(-4),
    runtime: c.runtime,
    sandbox: c.sandbox,
    active: !!c.runtimeKey,
    checkedAt: row.checked_at,
  };
}

export async function changeCloudflare(
  db: SqlDatabase,
  config: GatewayConfig,
  audit: AuditSink,
  principal: Principal,
  body: z.infer<typeof CloudflareBody>,
) {
  const owner = principal.subject;
  const event = { action: `swarm.cloudflare.${body.action}`, target: 'swarm' };
  const commit = durableCommit(db, audit, principal, { ...event, outcome: 'success' });
  const row = await read(db, owner);
  const unchanged = `(SELECT id FROM swarm_cloudflare WHERE owner=?1) IS ?2 AND NOT EXISTS
   (SELECT 1 FROM swarm_runs WHERE owner=?1 AND cloud_id=?2 AND (phase!='ended' OR content_state!='purged' OR content_next_at IS NOT NULL))`;
  const changed =
    'Reload the connection. Stop active sessions and delete their retained content or wait for expiry before replacing or disconnecting it.';
  const apply = async (sql: string, values: (string | number)[]) => {
    const applied = (results: readonly unknown[]) => batchChanges(results[0]) === 1;
    const result = await commit([db.prepare(sql).bind(owner, row?.id ?? null, ...values)], {
      guard: {
        sql: unchanged.replaceAll('?1', '?').replaceAll('?2', '?'),
        params: [owner, row?.id ?? null, owner, row?.id ?? null],
      },
      before: true,
      applied,
    });
    return applied(result) ? undefined : changed;
  };
  if (body.action === 'remove') {
    if (!row) return;
    return apply(`DELETE FROM swarm_cloudflare WHERE owner=?1 AND ${unchanged}`, []);
  }
  let c: Saved;
  try {
    const prior = body.action === 'test' && row ? await open(config, owner, row) : undefined;
    const source = body.action === 'save' ? body : prior;
    if (!source) throw new Error('Connection not found');
    const { accountId, apiToken, runtimeKey } = source;
    c = await discoverSwarm({ accountId, apiToken, runtimeKey });
    if (prior && (prior.runtime !== c.runtime || prior.sandbox !== c.sandbox || prior.subdomain !== c.subdomain))
      throw new Error('Target changed');
  } catch {
    await audit.record(principal, { ...event, outcome: 'denied' });
    return 'Check account access, one Swarm runtime, its SANDBOX binding and the linked Container. For execution, verify workers.dev, the signing key and a direct model.';
  }
  if (body.action === 'test') {
    await commit([
      db
        .prepare('UPDATE swarm_cloudflare SET checked_at=? WHERE owner=? AND id=?')
        .bind(Date.now(), owner, row?.id ?? ''),
    ]);
    return;
  }
  const id = crypto.randomUUID().replaceAll('-', '').slice(0, 20);
  const sealed = await (await vault(config)).sealData(c, { owner, connectionId: id }, purpose);
  return apply(
    `INSERT INTO swarm_cloudflare (owner,id,key_id,iv,ciphertext,active,checked_at) SELECT ?1,?3,?4,?5,?6,?7,?8 WHERE ${unchanged}
 ON CONFLICT(owner) DO UPDATE SET id=excluded.id,key_id=excluded.key_id,iv=excluded.iv,ciphertext=excluded.ciphertext,active=excluded.active,checked_at=excluded.checked_at`,
    [id, sealed.keyId, sealed.iv, sealed.ciphertext, c.runtimeKey ? 1 : 0, Date.now()],
  );
}

export async function personalCloud(
  db: SqlDatabase,
  config: GatewayConfig,
  owner: string,
  expected?: string,
): Promise<{ id: string; runtime: SwarmRuntime } | undefined> {
  const row = await read(db, owner, true);
  if (!row || (expected && row.id !== expected)) return;
  return { id: row.id, runtime: client(await open(config, owner, row)) };
}
