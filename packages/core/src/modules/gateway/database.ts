import type { CallToolResult } from '@modelcontextprotocol/server';
import { recordDurably } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { type CatalogTool, policyRow } from '../../catalog/index.js';
import { evaluatePolicy } from '../../policy/evaluate.js';
import { isStopped } from '../../policy/owner-stop.js';
import { sha256Hex } from '../../skillx/skill-tree.js';
import type { UpstreamCredential } from '../../upstream/credential.js';
import type { TestConnectionResult, UpstreamSession, UpstreamTarget } from '../../upstream/upstream-client.js';
import { UpstreamError } from '../../upstream/upstream-error.js';
import type { GatewayContext } from './context.js';
import { profileAllowsConnection, profileAllowsTool } from './profile-store.js';

const runnerErrors = new Set([
  'schema_changed',
  'query_timeout',
  'cancelled',
  'invalid_query',
  'invalid_source',
  'result_too_large',
  'query_failed',
  'source_busy',
  'not_found',
  'too_many_rows',
  'write_refused',
  'write_uncertain',
  'statement_failed',
]);

const writes = new Set(['db_insert', 'db_update', 'db_delete', 'db_execute']);
/** The tools of a database that change it. Every other one must be a read. */
export const isDatabaseWrite = (name: string) => writes.has(name);

/** Anything else in a result is untrusted data, even if it looks like a diagnostic. */
export function databaseOutcome(result: CallToolResult): Record<string, string | number | boolean> {
  const raw = result.structuredContent;
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  if (result.isError) {
    const error = value?.error;
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    return { code: typeof code === 'string' && runnerErrors.has(code) ? code : 'query_failed' };
  }
  const meta = value?.meta;
  if (!meta || typeof meta !== 'object') return {};
  const facts: Record<string, number | boolean> = {};
  if ('truncated' in meta && typeof meta.truncated === 'boolean') facts.truncated = meta.truncated;
  if ('version' in meta && typeof meta.version === 'number' && Number.isSafeInteger(meta.version) && meta.version > 0)
    facts.operationVersion = meta.version;
  if (Array.isArray(value?.rows) && value.rows.length <= 200) facts.rowsReturned = value.rows.length;
  const affected = value?.affected;
  if (typeof affected === 'number' && Number.isInteger(affected) && affected >= 0) facts.rowsChanged = affected;
  for (const key of ['prepareMs', 'queueMs', 'executionMs', 'filteringMs']) {
    const timing = (meta as Record<string, unknown>)[key];
    if (typeof timing === 'number' && Number.isInteger(timing) && timing >= 0 && timing <= 60_000) facts[key] = timing;
  }
  return facts;
}

export function validRunnerCredential(credential: UpstreamCredential) {
  const headers = Object.entries(credential.headers ?? {});
  return (
    credential.type === 'api_key' &&
    headers.length === 1 &&
    headers.some(
      ([key, value]) => key.toLowerCase() === 'authorization' && /^Bearer [A-Za-z0-9_-]{32,256}$/.test(value),
    )
  );
}

/** A runner's reads and its two write tools can enter this catalog. Its local grant is authoritative. */
export function checkRunner(session: UpstreamSession & Pick<TestConnectionResult, 'tools'>) {
  if (
    session.serverInfo?.name !== 'agentkit-database-runner' ||
    session.capabilities?.prompts ||
    session.capabilities?.resources ||
    session.tools.some(
      (tool) =>
        !tool.description ||
        tool.description.length > 4000 ||
        (isDatabaseWrite(tool.name)
          ? tool.annotations?.readOnlyHint !== false
          : tool.annotations?.readOnlyHint !== true || tool.annotations.destructiveHint === true),
    )
  ) {
    throw new UpstreamError(
      'protocol_error',
      'Expected an AgentKit database runner with reads and changes of data only',
    );
  }
}

/** Add protocol headers outside the stored credential, after choosing the fixed destination. */
export function runnerTransport(send: UpstreamTarget['fetch']): UpstreamTarget['fetch'] {
  return (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set('X-AgentKit-Database', '1');
    return send(url, { ...init, headers });
  };
}

export async function databaseDispatch(
  ctx: GatewayContext,
  principal: Principal,
  tool: CatalogTool,
  approved: boolean,
  credential: UpstreamCredential,
  evidence: Record<string, string>,
  /** The account's permission mode as the call was decided, which a write depends on. */
  automatic: boolean,
) {
  const started = ctx.now();
  const owner = principal.subject;
  const id = tool.connectionId;
  const iv = ctx.connections.sealedIv(credential);
  if (!iv) throw new UpstreamError('auth_required', 'Missing database runner grant');
  const [connection, current, profile, stopped, sameGrant] = await Promise.all([
    ctx.connections.get(owner, id),
    ctx.catalog.get(owner, id, tool.name),
    ctx.profiles.effective(owner),
    isStopped(ctx.db, principal),
    ctx.db
      .prepare('SELECT 1 FROM upstream_credentials WHERE owner=? AND connection_id=? AND iv=?')
      .bind(owner, id, iv)
      .first(),
  ]);
  if (
    !sameGrant ||
    stopped ||
    !connection?.enabled ||
    connection.kind !== 'database' ||
    !profileAllowsConnection(profile, id) ||
    !profileAllowsTool(profile, id, tool.name) ||
    !current?.enabled ||
    current.hold ||
    !current.description ||
    (!isDatabaseWrite(current.name) && current.risk !== 'read') ||
    current.fingerprint !== tool.fingerprint ||
    current.approvedFingerprint !== tool.fingerprint
  ) {
    throw new UpstreamError('blocked_destination', 'Database operation is no longer authorized');
  }
  const subjectTool = { subject: owner, tool: policyRow(current) };
  const [discover, invoke] = await Promise.all([
    evaluatePolicy(ctx.db, { ...subjectTool, action: 'discover' }),
    evaluatePolicy(ctx.db, { ...subjectTool, action: 'invoke', automatic }),
  ]);
  if (discover.effect !== 'allow' || invoke.effect === 'deny' || (invoke.effect === 'approval_required' && !approved)) {
    throw new UpstreamError('blocked_destination', 'Database access changed before dispatch');
  }
  // The authenticated runner checks this against its live, grant-bound tool definition.
  const policyMs = Math.max(0, ctx.now() - started);
  const [revision, policyRevision] = await Promise.all([
    sha256Hex(current.description),
    sha256Hex(JSON.stringify([discover.reason, discover.matched?.sort(), invoke.reason, invoke.matched?.sort()])),
  ]);
  await recordDurably(ctx.db, ctx.audit, principal, {
    action: 'gateway.database.dispatch',
    target: `${id}/${tool.name}`,
    outcome: 'allowed',
    detail: { ...evidence, revision, policy: invoke.reason, policyRevision, policyMs, toolRevision: current.revision },
  });
  return revision;
}
