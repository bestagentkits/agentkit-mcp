import { DataTable, Locked, Panel, RefreshButton, Resource, Status, Time, useNow } from '../components.js';
import { connectionTone, holds } from '../format.js';
import { href, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { ExposureSettings, useProfiles } from './exposure.js';

const MANAGE = 'mcp:manage';
export const PAGE_SIZE = 50;

export const pageOffset = (query: URLSearchParams, key: string) => {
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
  const profiles = useProfiles(manage);
  if (!manage) {
    return (
      <>
        <h1>My Servers</h1>
        <Locked scope={MANAGE} what="The connection list" />
      </>
    );
  }
  return (
    <>
      <div class="panel-head">
        <h1>My Servers</h1>
        <a class="button primary" href={href('/discover')}>
          Discover servers
        </a>
        <a class="button" href={href('/connections/new')}>
          Add a connection
        </a>
        <RefreshButton busy={list.loading} onClick={list.reload} />
      </div>
      <p class="meta">
        Credentials are sealed on the gateway and never shown here. Choose a server to test, refresh, reconnect or
        disconnect it.
      </p>
      <Panel title="Upstream MCP servers" id="connections">
        <Resource state={list} now={now} label="connections">
          {(data) => (
            <>
              <DataTable
                caption={`Connections ${data.items.length === 0 ? 0 : offset + 1} to ${offset + data.items.length} of ${data.total}`}
                rows={data.items}
                rowKey={(item) => item.id}
                empty="No connections yet. Discover a server or add your own endpoint."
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
      <ExposureSettings profiles={profiles} />
    </>
  );
}
