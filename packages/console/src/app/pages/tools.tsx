import { useEffect, useState } from 'preact/hooks';
import { DataTable, type InputEvent, Locked, Panel, RefreshButton, Resource, Status, useNow } from '../components.js';
import { policiesFor, ruleOutcome, toolInScope, toolRef } from '../exposure.js';
import { holds } from '../format.js';
import { linkTo, useReveal } from '../reveal.js';
import { href, navigate } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { pageOffset } from './connections.js';
import { usePolicies, useProfiles } from './exposure.js';
import { ToolInspector } from './tool-inspector.js';

const RISKS = ['read', 'write', 'destructive', 'unknown'];
const STATES = ['active', 'quarantined', 'stale'];
const LIMIT = 20;

export function toolFilters(query: URLSearchParams) {
  return {
    q: (query.get('q') ?? '').trim().slice(0, 128),
    connectionId: (query.get('connectionId') ?? '').slice(0, 64),
    risk: RISKS.find((value) => value === query.get('risk')) ?? '',
    state: STATES.find((value) => value === query.get('state')) ?? '',
  };
}

/** API endpoints and database queries have their own pages; here they show only for a server asked for. */
export const toolKind = (connectionId: string) => (connectionId ? {} : { kind: 'mcp' });

const refinements = [
  ['approval_required', 'Needs approval'],
  ['allow', 'Allowed by owner rules'],
  ['deny', 'Denied by owner rules'],
  ['included', 'In profile'],
  ['excluded', 'Excluded by profile'],
  ['pinned', 'Pinned'],
  ['app', 'MCP App view'],
] as const;
export function pageRefinement(query: URLSearchParams) {
  return refinements.find(([value]) => value === query.get('refine'))?.[0] ?? '';
}

export function ToolExplorerPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, 'mcp:manage');
  const filters = toolFilters(query);
  const [draft, setDraft] = useState(filters);
  const filterKey = JSON.stringify(filters);
  useEffect(() => setDraft(filters), [filterKey]);
  const set = (key: keyof typeof filters) => (event: InputEvent) => {
    setDraft({ ...draft, [key]: event.currentTarget.value });
  };
  const offset = pageOffset(query, 'offset');
  const selected = query.get('tool');
  const refine = pageRefinement(query);
  const byPolicy = refine === 'approval_required' || refine === 'allow' || refine === 'deny';
  const byProfile = refine === 'included' || refine === 'excluded' || refine === 'pinned';
  const profiles = useProfiles(manage && (byProfile || !!selected));
  const policies = usePolicies(manage && (byPolicy || !!selected));
  const profile = profiles.result?.ok ? profiles.result.data.effective : undefined;
  const rules = policies.result?.ok && policies.result.data.complete ? policies.result.data : undefined;
  const missing = (byProfile && !profile) || (byPolicy && !rules);
  const list = useResource(
    manage
      ? () => client.get('GET /tools', {}, { ...filters, ...toolKind(filters.connectionId), offset, limit: LIMIT })
      : null,
    [manage, filterKey, offset],
  );
  const servers = useResource(manage ? () => client.get('GET /connections', {}, { kind: 'mcp', limit: 100 }) : null, [
    manage,
  ]);
  const connections = servers.result?.ok ? servers.result.data.items : [];
  const link = (start: number, tool?: string) =>
    href('/tools', { ...filters, refine, offset: start ? String(start) : undefined, tool });
  // The inspector is above the table: it is on screen only once its tool is in the loaded page.
  const inspected = selected && list.result?.ok ? selected : null;
  useReveal(
    inspected,
    () => document.getElementById('tool-inspector-title'),
    (ref) => linkTo(link(offset, ref)),
  );
  if (!manage)
    return (
      <>
        <h1>Servers</h1>
        <Locked scope="mcp:manage" what="The tool explorer" />
      </>
    );
  return (
    <>
      <div class="panel-head">
        <h1>Servers</h1>
        <RefreshButton
          busy={list.loading}
          onClick={() => {
            list.reload();
            servers.reload();
            if (byProfile || selected) profiles.reload();
            if (byPolicy || selected) policies.reload();
          }}
        />
      </div>
      <p class="meta">
        Search the tools of your servers. Inspect schemas and permissions without calling a tool. API endpoints are in{' '}
        <a href={href('/api-vault')}>API Vault</a>, database queries in <a href={href('/databases')}>Databases</a>.
      </p>
      <form
        class="filters"
        onSubmit={(event) => {
          event.preventDefault();
          navigate(href('/tools', { ...draft, refine, q: draft.q.trim() }));
        }}
      >
        <label class="field">
          Search tools
          <input
            name="q"
            type="search"
            maxLength={128}
            value={draft.q}
            onInput={set('q')}
            placeholder="Name, description or schema field"
          />
        </label>
        <label class="field">
          Server
          <select name="connectionId" value={draft.connectionId} onInput={set('connectionId')}>
            <option value="">All servers</option>
            {draft.connectionId && !connections.some((item) => item.id === draft.connectionId) && (
              <option value={draft.connectionId}>{draft.connectionId}</option>
            )}
            {connections.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          Risk
          <select name="risk" value={draft.risk} onInput={set('risk')}>
            <option value="">All risks</option>
            {RISKS.map((risk) => (
              <option key={risk} value={risk}>
                {risk}
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          State
          <select name="state" value={draft.state} onInput={set('state')}>
            <option value="">All states</option>
            {STATES.map((state) => (
              <option key={state} value={state}>
                {state}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">Search</button>
        <a href={href('/tools')} onClick={() => setDraft(toolFilters(new URLSearchParams()))}>
          Reset
        </a>
      </form>
      {servers.result && !servers.result.ok && (
        <p class="meta">Server list unavailable. You can still search by server name.</p>
      )}
      <div class="filters">
        <label class="field">
          Refine this page
          <select
            value={refine}
            onChange={(e) =>
              navigate(
                href('/tools', {
                  ...filters,
                  offset: offset ? String(offset) : undefined,
                  refine: e.currentTarget.value,
                }),
              )
            }
          >
            <option value="">All tools on this page</option>
            {refinements.map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </label>
        <p class="meta">
          Owner rules and profile only. Client grants and gateway policy still apply. Find resources and prompts in{' '}
          <a href={href('/connections')}>each server</a>.
        </p>
      </div>
      <Resource state={list} now={now} label="tools">
        {({ items, nextOffset }) => {
          const visible = items.filter((item) => {
            const { connectionId, name } = item;
            if (byPolicy)
              return (
                !!rules &&
                ruleOutcome(policiesFor(rules.items, connectionId, name), 'invoke', item.risk, rules.automatic)
                  .effect === refine
              );
            if (refine === 'app') return !!item.view?.resourceUri;
            if (byProfile)
              return (
                !!profile &&
                (refine === 'pinned'
                  ? profile.pinned.includes(toolRef(connectionId, name))
                  : toolInScope(profile, connectionId, name) === (refine === 'included'))
              );
            return true;
          });
          const current = visible.find((item) => toolRef(item.connectionId, item.name) === selected);
          return (
            <>
              {current ? (
                <ToolInspector
                  profiles={profiles}
                  policies={policies}
                  key={`${selected}-${current.fingerprint}`}
                  tool={current}
                  close={link(offset)}
                />
              ) : (
                selected &&
                !missing && <p role="status">This tool is no longer on this page. Search again to check its status.</p>
              )}
              <Panel title="Connected tools" id="tools">
                {missing && (
                  <p role="status">
                    {profiles.loading || policies.loading
                      ? 'Loading access details…'
                      : 'Access details unavailable or incomplete. Refresh or clear the page filter.'}
                  </p>
                )}
                {!missing && !!items.length && !visible.length && (
                  <p>No matches on this page. Try another page or clear the page filter.</p>
                )}
                {!items.length && (
                  <p class="empty-state">
                    No tools found. Clear your filters or <a href={href('/connections')}>check your connections</a> and
                    refresh their catalogs.
                  </p>
                )}
                {!!visible.length && (
                  <div class="server-table tool-table">
                    <DataTable
                      stack
                      caption={`Tools from ${offset + 1}`}
                      rows={visible}
                      rowKey={(item) => toolRef(item.connectionId, item.name)}
                      empty="No tools."
                      columns={[
                        {
                          header: 'Tool',
                          render: (item) => (
                            <span class="server-cell">
                              <a href={link(offset, toolRef(item.connectionId, item.name))}>{item.name}</a>
                              <span class="meta">
                                {(item.description || item.title || 'No description.').slice(0, 160)}
                              </span>
                            </span>
                          ),
                        },
                        { header: 'Server', render: (item) => item.connection },
                        { header: 'Risk', render: (item) => item.risk },
                        {
                          header: 'Status',
                          render: (item) => (
                            <Status
                              tone={item.state === 'active' && item.connectionEnabled && item.enabled ? 'ok' : 'warn'}
                            >
                              {!item.connectionEnabled
                                ? 'server disabled'
                                : !item.enabled
                                  ? 'tool disabled'
                                  : item.state}
                            </Status>
                          ),
                        },
                        {
                          header: 'Action',
                          render: (item) => (
                            <a
                              href={link(offset, toolRef(item.connectionId, item.name))}
                              aria-label={`Inspect ${item.name} on ${item.connection}`}
                            >
                              Inspect schema
                            </a>
                          ),
                        },
                      ]}
                    />
                  </div>
                )}
                <nav class="filters" aria-label="Tool pages">
                  {offset > 0 && <a href={link(Math.max(0, offset - LIMIT))}>Previous page</a>}
                  {nextOffset !== null && <a href={link(nextOffset)}>Next page</a>}
                </nav>
              </Panel>
            </>
          );
        }}
      </Resource>
    </>
  );
}
