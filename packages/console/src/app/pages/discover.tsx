import type { ServerCatalog } from '@agentkit-mcp/core/console-api';
import { type InputEvent, Locked, Resource, useNow } from '../components.js';
import { holds } from '../format.js';
import { href, navigate } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { useExistingConnections } from './connection-new.js';
import { ConnectedLinks, ServerDetail, Transports } from './server-detail.js';

type Server = ServerCatalog['items'][number];

export function matchesTransport(server: Server, filter: string) {
  if (filter === 'http') return server.endpoints.length > 0;
  if (filter === 'package') return server.packaged;
  if (filter === 'sse') return server.sse;
  return true;
}

export function DiscoverPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, 'mcp:manage');
  const search = query.get('search') ?? '';
  const cursor = query.get('cursor') ?? undefined;
  const filter = query.get('transport') ?? '';
  const selected = query.get('server');
  const catalog = useResource(manage ? () => client.serverCatalog({ search: search || undefined, cursor }) : null, [
    manage,
    search,
    cursor,
  ]);
  const connections = useExistingConnections();
  const here = { search, cursor, transport: filter };
  if (!manage)
    return (
      <>
        <h1>Servers</h1>
        <Locked scope="mcp:manage" what="Server discovery" />
      </>
    );
  return (
    <>
      <div class="panel-head">
        <h1>Servers</h1>
        <a class="button" href={href('/connections/new')}>
          Add custom server
        </a>
      </div>
      <p class="meta">
        Search the official MCP Registry by server name. Searches go to the public registry. Only Streamable HTTP
        endpoints can connect here.
      </p>
      {!selected && (
        <form
          class="filters"
          key={search}
          onSubmit={(event) => {
            event.preventDefault();
            const value = String(new FormData(event.currentTarget).get('search') ?? '').trim();
            navigate(href('/discover', { search: value, transport: filter }));
          }}
        >
          <label class="field field-wide">
            Server name
            <input
              type="search"
              name="search"
              defaultValue={search}
              pattern="[A-Za-z0-9._\/ \-]{3,100}"
              title="Use letters, digits, dots, spaces, slashes, underscores or hyphens."
              minLength={3}
              maxLength={100}
              placeholder="Search at least 3 characters"
              autoComplete="off"
            />
          </label>
          <button class="primary" type="submit">
            Search
          </button>
          <label class="field">
            Transport on this page
            <select
              value={filter}
              onChange={(e: InputEvent) => navigate(href('/discover', { ...here, transport: e.currentTarget.value }))}
            >
              <option value="">All transports</option>
              <option value="http">Streamable HTTP</option>
              <option value="package">Package</option>
              <option value="sse">Legacy SSE</option>
            </select>
          </label>
          <a href={href('/discover')}>Reset</a>
        </form>
      )}
      {connections.result && !connections.result.ok && (
        <p class="notice">
          Saved servers could not be checked.{' '}
          <button type="button" onClick={connections.reload}>
            Retry connection list
          </button>
        </p>
      )}
      <Resource state={catalog} now={now} label="MCP Registry">
        {(page) => {
          if (selected) {
            const server = page.items.find((item) => item.name === selected);
            return server ? (
              <ServerDetail
                connections={connections}
                key={server.name}
                server={server}
                back={href('/discover', here)}
              />
            ) : (
              <p>
                This listing is no longer on this page. <a href={href('/discover', here)}>Return to results</a>
              </p>
            );
          }
          const results = page.items.filter((item) => matchesTransport(item, filter));
          return (
            <>
              <p class="meta" role="status">
                {results.length
                  ? `${results.length} listings on this page`
                  : 'No matching listings on this page. Change filters or try another search.'}
              </p>
              <ul class="rows registry">
                {results.map((item) => (
                  <li key={item.name}>
                    <span class="row-icon" aria-hidden="true">
                      {item.title.charAt(0).toUpperCase()}
                    </span>
                    <div class="row-main">
                      <h2 class="row-title">{item.title}</h2>
                      <p class="row-sub">
                        {item.name} · {item.version}
                      </p>
                      <p class="row-sub">{item.description}</p>
                      <Transports server={item} />
                      <ConnectedLinks server={item} connections={connections} />
                    </div>
                    <a
                      class="button"
                      href={href('/discover', { ...here, server: item.name })}
                      aria-label={`View details for ${item.name}`}
                    >
                      View details
                    </a>
                  </li>
                ))}
              </ul>
              <nav class="pager" aria-label="Registry pages">
                {cursor && (
                  <a class="button" href={href('/discover', { search, transport: filter })}>
                    First page
                  </a>
                )}
                {page.nextCursor && page.nextCursor !== cursor && (
                  <a class="button" href={href('/discover', { ...here, cursor: page.nextCursor })}>
                    Next page
                  </a>
                )}
              </nav>
            </>
          );
        }}
      </Resource>
    </>
  );
}
