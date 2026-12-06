import type { ToolDetail } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import {
  DataTable,
  FailureNotice,
  KeyValues,
  Locked,
  Panel,
  RefreshButton,
  Resource,
  Status,
  Time,
  useNow,
} from '../components.js';
import { connectionTone, holds } from '../format.js';
import { href, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';

const MANAGE = 'mcp:manage';
const PAGE_SIZE = 50;

const pageOffset = (query: URLSearchParams, key: string) => {
  const value = query.get(key) ?? '';
  return /^\d{1,6}$/.test(value) ? Number(value) : 0;
};

export function ConnectionsPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const offset = pageOffset(query, 'offset');
  const list = useResource(manage ? () => client.get('GET /connections', {}, { limit: PAGE_SIZE, offset }) : null, [
    manage,
    offset,
  ]);
  if (!manage) {
    return (
      <>
        <h1>Connections</h1>
        <Locked scope={MANAGE} what="The connection list" />
      </>
    );
  }
  return (
    <>
      <div class="panel-head">
        <h1>Connections</h1>
        <RefreshButton busy={list.loading} onClick={list.reload} />
      </div>
      <p class="meta">
        Read only in this version: add, edit and delete connections with the management API or the <code>ak</code> CLI.
        Credentials are sealed on the gateway and never shown here.
      </p>
      <Panel title="Upstream MCP servers" id="connections">
        <Resource state={list} now={now} label="connections">
          {(data) => (
            <>
              <DataTable
                caption={`Connections ${data.items.length === 0 ? 0 : offset + 1} to ${offset + data.items.length} of ${data.total}`}
                rows={data.items}
                rowKey={(item) => item.id}
                empty="No connections yet."
                columns={[
                  {
                    header: 'Name',
                    render: (item) => <a href={href(`/connections/${segment(item.id)}`)}>{item.name}</a>,
                  },
                  {
                    header: 'Status',
                    render: (item) => (
                      <Status tone={connectionTone(item.status, item.enabled)}>
                        {item.enabled ? item.status : 'disabled'}
                      </Status>
                    ),
                  },
                  { header: 'Auth', render: (item) => item.authType },
                  {
                    header: 'Protocol',
                    render: (item) => item.negotiatedVersion ?? <span class="meta">not negotiated</span>,
                  },
                  { header: 'Last refreshed', render: (item) => <Time value={item.lastRefreshedAt} now={now} /> },
                ]}
              />
              <nav aria-label="Connection pages" class="filters">
                {offset > 0 ? (
                  <a class="button" href={href('/connections', { offset: String(Math.max(0, offset - PAGE_SIZE)) })}>
                    Previous page
                  </a>
                ) : null}
                {data.nextOffset !== null ? (
                  <a class="button" href={href('/connections', { offset: String(data.nextOffset) })}>
                    Next page
                  </a>
                ) : null}
              </nav>
            </>
          )}
        </Resource>
      </Panel>
    </>
  );
}

type ActionAnswer = { action: 'test' | 'refresh'; result: ApiResult<unknown> };

function ActionResult({ answer }: { answer: ActionAnswer }) {
  const { action, result } = answer;
  if (!result.ok) {
    return (
      <>
        <FailureNotice failure={result} />
        {result.kind === 'offline' ? (
          <p class="meta">
            The outcome is unknown: the gateway may have run the {action}. Reload the connection before trying again.
          </p>
        ) : null}
      </>
    );
  }
  const data = result.data as { ok?: boolean; error?: string; message?: string; catalog?: Record<string, number> };
  if (action === 'test') {
    return data.ok ? (
      <div class="notice" role="status">
        <Status tone="ok">test passed</Status> The upstream answered.
      </div>
    ) : (
      <div class="notice notice-error" role="alert">
        <Status tone="error">test failed</Status> {data.error ?? 'unknown'}: {data.message ?? 'no detail'}
      </div>
    );
  }
  const catalog = data.catalog ?? {};
  return (
    <div class="notice" role="status">
      <Status tone="ok">catalog refreshed</Status> {catalog.total ?? 0} tools: {catalog.added ?? 0} added,{' '}
      {catalog.changed ?? 0} changed, {catalog.quarantined ?? 0} quarantined, {catalog.removed ?? 0} removed.
    </div>
  );
}

export function ConnectionPage({ id, query }: { id: string; query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const toolsOffset = pageOffset(query, 'toolsOffset');
  const selectedTool = query.get('tool');
  const connection = useResource(manage ? () => client.get('GET /connections/{id}', { id }) : null, [manage, id]);
  const health = useResource(manage ? () => client.get('GET /connections/{id}/health', { id }) : null, [manage, id]);
  const tools = useResource(
    manage ? () => client.get('GET /connections/{id}/tools', { id }, { limit: PAGE_SIZE, offset: toolsOffset }) : null,
    [manage, id, toolsOffset],
  );
  const [busy, setBusy] = useState<'test' | 'refresh' | null>(null);
  const [answer, setAnswer] = useState<ActionAnswer | null>(null);

  if (!manage) {
    return (
      <>
        <h1>Connection</h1>
        <Locked scope={MANAGE} what="Connection details" />
      </>
    );
  }

  // Each action is sent once; a lost answer is reported as unknown, never retried on its own.
  const run = async (action: 'test' | 'refresh') => {
    setBusy(action);
    setAnswer(null);
    const result =
      action === 'test'
        ? await client.post('POST /connections/{id}/test', { id })
        : await client.post('POST /connections/{id}/refresh', { id });
    setBusy(null);
    setAnswer({ action, result });
    connection.reload();
    health.reload();
    if (action === 'refresh') tools.reload();
  };

  const toolRows = tools.result?.ok ? tools.result.data.items : [];
  const tool = selectedTool ? toolRows.find((row) => row.name === selectedTool) : undefined;

  return (
    <>
      <p>
        <a href={href('/connections')}>← All connections</a>
      </p>
      <Resource state={connection} now={now} label="the connection">
        {(data) => (
          <>
            <div class="panel-head">
              <h1>{data.connection.name}</h1>
              <button type="button" onClick={() => run('test')} disabled={busy !== null} aria-busy={busy === 'test'}>
                {busy === 'test' ? 'Testing…' : 'Test connection'}
              </button>
              <button
                type="button"
                onClick={() => run('refresh')}
                disabled={busy !== null || !data.connection.enabled}
                aria-busy={busy === 'refresh'}
                title={data.connection.enabled ? undefined : 'Enable the connection before refreshing its catalog'}
              >
                {busy === 'refresh' ? 'Refreshing…' : 'Refresh catalog'}
              </button>
            </div>
            {answer ? <ActionResult answer={answer} /> : null}
            <Panel title="Connection" id="connection">
              <KeyValues
                items={[
                  [
                    'Status',
                    <Status tone={connectionTone(data.connection.status, data.connection.enabled)}>
                      {data.connection.enabled ? data.connection.status : 'disabled'}
                    </Status>,
                  ],
                  ['URL', <code>{data.connection.url}</code>],
                  ['Auth', data.connection.authType],
                  ['Protocol', data.connection.negotiatedVersion],
                  ['Trusts annotations', data.connection.trustAnnotations ? 'yes' : 'no'],
                  ['Auto-approves content', data.connection.autoApproveContent ? 'yes' : 'no'],
                  ['Last error', data.connection.lastError],
                  ['Last refreshed', <Time value={data.connection.lastRefreshedAt} now={now} />],
                  ['Created', <Time value={data.connection.createdAt} now={now} />],
                ]}
              />
            </Panel>
          </>
        )}
      </Resource>
      <Panel title="Health" id="health">
        <Resource state={health} now={now} label="connection health">
          {(data) => (
            <KeyValues
              items={[
                ['Last success', <Time value={data.health.lastSuccessAt} now={now} />],
                ['Last error', <Time value={data.health.lastErrorAt} now={now} />],
                ['Error code', data.health.lastErrorCode],
                [
                  'OAuth grant',
                  data.health.auth.oauth ? (
                    <>
                      {data.health.auth.oauth.refreshable ? 'refreshable' : 'not refreshable'}, expires{' '}
                      <Time value={data.health.auth.oauth.expiresAt} now={now} />
                    </>
                  ) : data.health.auth.type === 'oauth' ? null : (
                    'not used'
                  ),
                ],
                ['Next step', data.health.hint ?? 'none needed'],
              ]}
            />
          )}
        </Resource>
      </Panel>
      {tool ? (
        <Panel
          title={`Tool ${tool.name}`}
          id="tool"
          actions={
            <a
              href={href(`/connections/${segment(id)}`, { toolsOffset: toolsOffset ? String(toolsOffset) : undefined })}
            >
              Close
            </a>
          }
        >
          <ToolView tool={tool} now={now} />
        </Panel>
      ) : null}
      <Panel title="Tools" id="tools">
        <Resource state={tools} now={now} label="tools">
          {(data) => (
            <>
              <DataTable
                caption={`Catalogued tools, from ${toolsOffset + 1}`}
                rows={data.items}
                rowKey={(row) => row.name}
                empty="No tool is catalogued; refresh the catalog."
                columns={[
                  {
                    header: 'Tool',
                    render: (row) => (
                      <a
                        href={href(`/connections/${segment(id)}`, {
                          tool: row.name,
                          toolsOffset: toolsOffset ? String(toolsOffset) : undefined,
                        })}
                      >
                        {row.title ?? row.name}
                      </a>
                    ),
                  },
                  { header: 'State', render: (row) => <ToolState tool={row} /> },
                  { header: 'Risk', render: (row) => row.risk },
                  { header: 'Revision', numeric: true, render: (row) => String(row.revision) },
                ]}
              />
              <nav aria-label="Tool pages" class="filters">
                {toolsOffset > 0 ? (
                  <a
                    class="button"
                    href={href(`/connections/${segment(id)}`, {
                      toolsOffset: String(Math.max(0, toolsOffset - PAGE_SIZE)),
                    })}
                  >
                    Previous tools
                  </a>
                ) : null}
                {data.nextOffset !== null ? (
                  <a
                    class="button"
                    href={href(`/connections/${segment(id)}`, { toolsOffset: String(data.nextOffset) })}
                  >
                    Next tools
                  </a>
                ) : null}
              </nav>
            </>
          )}
        </Resource>
      </Panel>
    </>
  );
}

function ToolState({ tool }: { tool: ToolDetail }) {
  if (!tool.enabled) return <Status tone="unknown">disabled</Status>;
  if (tool.state === 'quarantined') return <Status tone="warn">quarantined</Status>;
  if (tool.state === 'stale') return <Status tone="unknown">stale</Status>;
  return <Status tone="ok">{tool.state}</Status>;
}

function ToolView({ tool, now }: { tool: ToolDetail; now: number }) {
  const approved = tool.approvedFingerprint === tool.fingerprint;
  return (
    <>
      <KeyValues
        items={[
          ['Name', <code>{tool.name}</code>],
          ['Description', tool.description],
          ['State', <ToolState tool={tool} />],
          ['Risk', tool.risk],
          ['Fingerprint', <code>{tool.fingerprint}</code>],
          [
            'Approved fingerprint',
            tool.approvedFingerprint ? (
              <>
                <code>{tool.approvedFingerprint}</code>{' '}
                {approved ? '(current)' : <Status tone="warn">changed since approval</Status>}
              </>
            ) : (
              'never approved'
            ),
          ],
          ['Discovered', <Time value={tool.discoveredAt} now={now} />],
        ]}
      />
      <h3>Input schema</h3>
      <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
      {tool.annotations ? (
        <>
          <h3>Annotations (as the upstream declares them)</h3>
          <pre>{JSON.stringify(tool.annotations, null, 2)}</pre>
        </>
      ) : null}
    </>
  );
}
