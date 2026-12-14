import type { ConnectionView, ServerCatalog } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { Panel, Status } from '../components.js';
import { href, segment } from '../router.js';
import { AddOne, type useExistingConnections } from './connection-new.js';

type Server = ServerCatalog['items'][number];
type Connections = ReturnType<typeof useExistingConnections>;

export function connectionName(name: string) {
  const slug = (name.split('/').at(-1) ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  return (/^[a-z]/.test(slug) ? slug : `mcp-${slug}`).slice(0, 32);
}

export function Transports({ server }: { server: Server }) {
  return (
    <div class="market-meta">
      {server.endpoints.length > 0 && <Status tone="ok">Streamable HTTP</Status>}
      {server.requiresSetup && <Status tone="warn">Custom setup</Status>}
      {server.sse && <Status tone="unknown">Legacy SSE</Status>}
      {server.packaged && <Status tone="unknown">Package</Status>}
      {!server.endpoints.length && !server.requiresSetup && !server.sse && !server.packaged && (
        <Status tone="unknown">No supported endpoint</Status>
      )}
    </div>
  );
}

export function connectedServers(
  server: Pick<Server, 'endpoints'>,
  rows: readonly Pick<ConnectionView, 'url' | 'name' | 'id'>[],
) {
  return rows.filter((row) => server.endpoints.includes(row.url));
}

export function ConnectedLinks({ server, connections }: { server: Server; connections: Connections }) {
  if (!connections.result?.ok) return null;
  return (
    <>
      {connectedServers(server, connections.result.data.items).map((row) => (
        <a key={row.id} href={href(`/connections/${segment(row.id)}`)}>
          Already connected · {row.name}
        </a>
      ))}
    </>
  );
}

export function ServerDetail({
  server,
  back,
  connections,
}: {
  server: Server;
  back: string;
  connections: Connections;
}) {
  const [selected, select] = useState<string>();
  return (
    <>
      <p>
        <a href={back}>← Registry results</a>
      </p>
      <Panel title={server.title} id="registry-entry">
        <p class="meta">
          {server.name} · {server.version}
        </p>
        <p>
          Publisher namespace <strong>{server.publisher}</strong>
          {server.website && (
            <>
              {' '}
              ·{' '}
              <a href={server.website} target="_blank" rel="noopener noreferrer">
                Publisher site ({new URL(server.website).hostname})
              </a>
            </>
          )}
        </p>
        <Transports server={server} />
        <ConnectedLinks server={server} connections={connections} />
        <p>{server.description}</p>
        <p>
          Verify the publisher and endpoint before sharing credentials. Registry listings are supplied by publishers.
        </p>
        {server.endpoints.map((url) => {
          const headers = server.requiredHeaders[url] ?? [];
          return (
            <div class="notice" key={url}>
              <code>{url}</code>
              {headers.length > 0 && <p>Required headers: {headers.join(', ')}</p>}
              {headers.length > 1 ? (
                <p>
                  This endpoint needs several headers.{' '}
                  <a data-native href={`${href('/connections/new')}#import-config`}>
                    Import a client configuration
                  </a>{' '}
                  with all required values.
                </p>
              ) : (
                <p>
                  <button type="button" aria-pressed={selected === url} onClick={() => select(url)}>
                    Set up connection
                  </button>
                </p>
              )}
            </div>
          );
        })}
        {server.requiresSetup && (
          <p>Some addresses require configuration. Ask the publisher for a fixed HTTPS endpoint.</p>
        )}
        {!server.endpoints.length && (
          <p>No compatible remote address listed. The gateway cannot run local packages or connect over legacy SSE.</p>
        )}
        <a href={href('/connections/new')}>Enter a custom address or import configuration</a>
      </Panel>
      {selected && server.endpoints.includes(selected) && (
        <AddOne
          connections={connections}
          headerName={server.requiredHeaders[selected]?.[0]}
          key={selected}
          name={connectionName(server.name)}
          url={selected}
        />
      )}
    </>
  );
}
