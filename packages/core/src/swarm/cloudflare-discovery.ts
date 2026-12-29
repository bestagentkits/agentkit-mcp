import * as z from 'zod/v4';
import { readBoundedText } from '../net/bounded-body.js';

export const workerLabel = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
type Account = { accountId: string; apiToken: string };
const namespace = z.object({ script: z.string().nullish(), class: z.string().nullish(), id: z.string() });
const pageInfo = z.object({
  page: z.int().positive(),
  per_page: z.int().positive(),
  count: z.int().nonnegative(),
  total_count: z.int().nonnegative(),
});
const app = z.object({ durable_objects: z.object({ namespace_id: z.string().optional() }).nullish() });
const settings = z.object({
  bindings: z.array(
    z.object({ name: z.string(), type: z.string(), service: z.string().optional(), entrypoint: z.string().optional() }),
  ),
});

/** Only gateway-written messages and discovered Worker labels may reach the owner. */
export class CloudflareVerificationError extends Error {
  constructor(
    message: string,
    readonly runtimes?: string[],
  ) {
    super(message);
  }
}

async function cloudflare(c: Account, path: string) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${c.accountId}/${path}`, {
    headers: { authorization: `Bearer ${c.apiToken}`, accept: 'application/json' },
    // Workers support manual redirects. Reject the 3xx without forwarding the bearer token.
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403)
      throw new CloudflareVerificationError(
        'Check the account ID and grant this token read access to Workers scripts and Containers in that account.',
      );
    throw new CloudflareVerificationError('Cloudflare could not verify this deployment. Try again in a few minutes.');
  }
  return z
    .object({ success: z.literal(true), result: z.unknown(), result_info: z.unknown().optional() })
    .parse(JSON.parse(await readBoundedText(response, 2 * 1024 * 1024)));
}

async function namespaces(c: Account) {
  const spaces = new Map<string, z.infer<typeof namespace>>();
  let total: number | undefined;
  // Never infer a unique runtime from a partial, drifting or repeated page.
  for (let page = 1; page <= 10; page++) {
    const answer = await cloudflare(c, `workers/durable_objects/namespaces?per_page=1000&page=${page}`);
    const rows = z.array(namespace).parse(answer.result);
    const info = pageInfo.parse(answer.result_info);
    total ??= info.total_count;
    if (info.page !== page || info.total_count !== total || info.count !== rows.length || rows.length > info.per_page)
      break;
    const before = spaces.size;
    for (const row of rows) spaces.set(row.id, row);
    if (spaces.size !== before + rows.length || spaces.size > total) break;
    if (spaces.size === total) return [...spaces.values()];
    if (rows.length < info.per_page) break;
  }
  throw new CloudflareVerificationError('Cloudflare returned an incomplete list of Durable Objects. Try again.');
}

export async function subdomain(c: Account) {
  return z.object({ subdomain: workerLabel }).parse((await cloudflare(c, 'workers/subdomain')).result).subdomain;
}

export async function discoverDeployment(c: Account, selected?: string) {
  const spaces = await namespaces(c);
  const agents = new Set(spaces.filter((n) => n.class === 'SwarmAgent').map((n) => n.script));
  const scripts = new Set<string>();
  for (const n of spaces) {
    if (n.class === 'SwarmRun' && n.script && agents.has(n.script) && workerLabel.safeParse(n.script).success)
      scripts.add(n.script);
  }
  if (!scripts.size)
    throw new CloudflareVerificationError('No Swarm runtime found. Deploy SwarmRun and SwarmAgent on the same Worker.');
  const runtime = selected ?? (scripts.size === 1 ? [...scripts][0] : undefined);
  if (!runtime || !scripts.has(runtime))
    throw new CloudflareVerificationError(
      'Choose a Swarm runtime in this account, then verify again.',
      [...scripts].sort(),
    );

  // Without per_page or page_token, Cloudflare lists all Container applications.
  const [worker, containers] = await Promise.all([
    cloudflare(c, `workers/scripts/${runtime}/settings`),
    cloudflare(c, 'containers/applications'),
  ]);
  const { bindings } = settings.parse(worker.result);
  const sandbox = bindings.find(
    (b) => b.name === 'SANDBOX' && b.type === 'service' && b.entrypoint === 'SandboxService',
  )?.service;
  if (!sandbox || !workerLabel.safeParse(sandbox).success)
    throw new CloudflareVerificationError('Bind SANDBOX to the SandboxService entrypoint on the selected runtime.');
  const target = spaces.find((n) => n.script === sandbox && n.class === 'SwarmSandbox');
  const apps = z.array(app).parse(containers.result);
  if (!target || !apps.some((a) => a.durable_objects?.namespace_id === target.id))
    throw new CloudflareVerificationError('Link the sandbox Container to the SwarmSandbox namespace of this runtime.');
  return { runtime, sandbox };
}
