import type { ConnectionView, ToolCatalogList } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ConsoleClient } from '../api.js';
import { ChangeOutcome, DataTable, Locked, RefreshButton, Resource, Status, useNow } from '../components.js';
import { databaseLink, isManaged } from '../databases.js';
import { connectionTone, formatTime, holds, relativeTime, serverStatus } from '../format.js';
import { Icon } from '../icons.js';
import { href, segment } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useChange, useConsole, useResource } from '../state.js';
import { AUTH_LABELS } from './connection-aside.js';
import { ExposureSettings, useProfiles } from './exposure.js';

const MANAGE = 'mcp:manage';
export const PAGE_SIZE = 50;

export const pageOffset = (query: URLSearchParams, key: string) => {
  const value = query.get(key) ?? '';
  return /^\d{1,6}$/.test(value) ? Number(value) : 0;
};

/** The server's address as a person reads it: host and path, without the scheme. */
export function serverAddress(url: string): string {
  try {
    const { host, pathname } = new URL(url);
    return pathname === '/' ? host : host + pathname;
  } catch {
    return url;
  }
}

/** The largest page `GET /tools` serves, and how many pages the Tools column reads at most. */
const TOOL_PAGE = 25;
const TOOL_PAGES = 40;

/** Every catalogued tool, page by page; `nextOffset` stays set when there are more than the bound. */
export async function readAllTools(client: Pick<ConsoleClient, 'get'>) {
  const items: ToolCatalogList['items'] = [];
  let offset = 0;
  for (let page = 1; ; page++) {
    const answer = await client.get('GET /tools', {}, { limit: TOOL_PAGE, offset });
    if (!answer.ok) return answer;
    items.push(...answer.data.items);
    const { nextOffset } = answer.data;
    if (nextOffset === null || page === TOOL_PAGES) return { ...answer, data: { items, nextOffset } };
    offset = nextOffset;
  }
}

/**
 * Tools per connection, only when the gateway listed every catalogued tool; a partial
 * list would show wrong numbers, so the column is left out then.
 */
export function toolCounts(
  answer: { items: readonly { connectionId: string; state: string }[]; nextOffset: number | null } | undefined,
): Map<string, number> | undefined {
  if (!answer || answer.nextOffset !== null) return undefined;
  const counts = new Map<string, number>();
  for (const tool of answer.items) {
    if (tool.state !== 'stale') counts.set(tool.connectionId, (counts.get(tool.connectionId) ?? 0) + 1);
  }
  return counts;
}

function RowAction({
  item,
  busy,
  onTest,
  onEnable,
}: {
  item: ConnectionView;
  busy: boolean;
  onTest: () => void;
  onEnable: () => void;
}) {
  if (!item.enabled) {
    return (
      <button type="button" disabled={busy} onClick={onEnable} aria-label={`Turn on ${item.name}`}>
        Turn on
      </button>
    );
  }
  if (item.status === 'auth_required') {
    return (
      <a class="button" href={href(`/connections/${segment(item.id)}`)} aria-label={`Sign in to ${item.name}`}>
        Sign in
      </a>
    );
  }
  if (item.status === 'error' || item.status === 'pending') {
    const label = item.status === 'error' ? 'Try again' : 'Test';
    return (
      <button type="button" disabled={busy} onClick={onTest} aria-label={`${label} ${item.name}`}>
        {label}
      </button>
    );
  }
  return null;
}

function GatewayAddress({ url }: { url: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <div class="gateway-address">
      <p>
        Your AI apps reach all of these through one address. <code>{url}</code>
      </p>
      <span role="status" class="meta">
        {feedback}
      </span>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(url);
            setFeedback('Copied');
          } catch {
            setFeedback('Select the address and copy it manually.');
          }
        }}
      >
        Copy address
      </button>
    </div>
  );
}

export function ConnectionsPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const shell = useShellData();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const offset = pageOffset(query, 'offset');
  const list = useResource(manage ? () => client.get('GET /connections', {}, { limit: PAGE_SIZE, offset }) : null, [
    manage,
    offset,
  ]);
  const tools = useResource(manage ? () => readAllTools(client) : null, [manage]);
  const profiles = useProfiles(manage);
  const change = useChange<unknown>();
  if (!manage) {
    return (
      <>
        <h1>Servers</h1>
        <Locked scope={MANAGE} what="The server list" />
      </>
    );
  }
  const counts = toolCounts(tools.result?.ok ? tools.result.data : undefined);
  const reload = () => {
    list.reload();
    tools.reload();
  };
  const run = async (label: string, send: Parameters<typeof change.run>[1]) => {
    if (!(await change.run(label, send))) return;
    reload();
    shell.connections.reload();
  };
  return (
    <>
      <div class="panel-head">
        <h1>Servers</h1>
        <a class="button ghost" href={href('/tools')}>
          <Icon name="search" />
          Search tools
        </a>
        <RefreshButton busy={list.loading} onClick={reload} />
        <a class="button-primary" href={href('/connections/new')}>
          <svg
            class="icon"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.75"
            stroke-linecap="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
          Add server
        </a>
      </div>
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(data) => {
            const test = data as { ok?: boolean; message?: string; error?: string };
            return test.ok === false
              ? `${change.last?.label} failed: ${test.message ?? test.error ?? 'no detail'}`
              : `${change.last?.label}: done.`;
          }}
        />
      ) : null}
      <Resource state={list} now={now} label="servers">
        {(data) =>
          data.total === 0 ? (
            <div class="empty-hero">
              <h2>No servers yet</h2>
              <p>Discover a server or add your own endpoint.</p>
              <div class="actions">
                <a class="button-primary" href={href('/discover')}>
                  Discover servers
                </a>
                <a class="button" href={href('/connections/new')}>
                  Add a server
                </a>
              </div>
            </div>
          ) : (
            <>
              <div class="server-table">
                <DataTable
                  stack
                  caption={`Servers ${data.items.length === 0 ? 0 : offset + 1} to ${offset + data.items.length} of ${data.total}`}
                  rows={data.items}
                  rowKey={(item) => item.id}
                  empty="No servers on this page."
                  columns={[
                    {
                      header: 'Server',
                      render: (item) => (
                        <span class="server-cell">
                          <span class="server-letter" aria-hidden="true">
                            {item.name.charAt(0).toUpperCase()}
                          </span>
                          <a
                            href={
                              item.kind === 'database'
                                ? databaseLink(item.id)
                                : href(`/connections/${segment(item.id)}`)
                            }
                          >
                            {item.name}
                          </a>
                          <span class="meta">{isManaged(item) ? 'Database' : serverAddress(item.url)}</span>
                        </span>
                      ),
                    },
                    {
                      header: 'Status',
                      render: (item) => (
                        <Status tone={connectionTone(item.status, item.enabled)}>{serverStatus(item)}</Status>
                      ),
                    },
                    ...(counts
                      ? [
                          {
                            header: 'Tools',
                            numeric: true,
                            render: (item: ConnectionView) => String(counts.get(item.id) ?? 0),
                          },
                        ]
                      : []),
                    { header: 'Sign-in', render: (item) => AUTH_LABELS[item.authType] },
                    {
                      header: 'Last refreshed',
                      render: (item) => (
                        <span title={formatTime(item.lastRefreshedAt) ?? undefined}>
                          {item.lastRefreshedAt === null ? 'never' : relativeTime(item.lastRefreshedAt, now)}
                        </span>
                      ),
                    },
                    {
                      header: 'Action',
                      render: (item) => (
                        <RowAction
                          item={item}
                          busy={change.busy !== null}
                          onTest={() =>
                            run(`Test ${item.name}`, () => client.post('POST /connections/{id}/test', { id: item.id }))
                          }
                          onEnable={() =>
                            run(`Turn on ${item.name}`, () =>
                              client.patch('PATCH /connections/{id}', { id: item.id }, { enabled: true }),
                            )
                          }
                        />
                      ),
                    },
                  ]}
                />
              </div>
              <nav aria-label="Server pages" class="pager">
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
          )
        }
      </Resource>
      <details class="server-exposure">
        <summary>Exposure profile</summary>
        <ExposureSettings profiles={profiles} />
      </details>
      <GatewayAddress url={session.resourceUrl} />
    </>
  );
}
