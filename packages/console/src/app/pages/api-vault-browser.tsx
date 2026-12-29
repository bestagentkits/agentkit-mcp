import type { ConnectionView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { type Draft, definition, object, stringValue } from '../api-vault-draft.js';
import { type OperationRow, readOperations } from '../api-vault-views.js';
import { Status, Time } from '../components.js';
import { connectionTone, type Tone } from '../format.js';
import { Icon } from '../icons.js';
import { href, segment } from '../router.js';

export const sections = {
  operations: 'Operations',
  environments: 'Environments',
  credentials: 'Credentials & secrets',
  versions: 'Versions',
  history: 'Recent calls',
};
export type Section = keyof typeof sections;

export const collectionUrl = (id: string, view: Section = 'operations') =>
  href(`/api-vault/${segment(id)}`, { view: view === 'operations' ? undefined : view });

const statuses = { all: 'All collections', connected: 'Connected', attention: 'Needs attention', disabled: 'Disabled' };
const groupOf = (item: ConnectionView) =>
  !item.enabled ? 'disabled' : item.status === 'connected' ? 'connected' : 'attention';

export const connectionLabel = (item: ConnectionView) =>
  !item.enabled ? 'Disabled' : item.status === 'auth_required' ? 'Sign-in required' : item.status;

export function CollectionList({ items, now, total }: { items: ConnectionView[]; now: number; total: number }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<keyof typeof statuses>('all');
  const visible = items.filter(
    (item) =>
      (filter === 'all' || groupOf(item) === filter) &&
      `${item.name} ${item.url}`.toLowerCase().includes(search.trim().toLowerCase()),
  );
  if (!items.length)
    return (
      <div class="vault-empty">
        <Icon name="library" />
        <h3>{total ? 'No collections on this page' : 'Create your first API collection'}</h3>
        <p class="meta">
          Import a public OpenAPI URL, a Postman file or cURL, or start from a base URL. Then add environment
          credentials and review the endpoints your agents can use.
        </p>
      </div>
    );
  return (
    <>
      <fieldset class="vault-summary" aria-label="Filter by collection status">
        {(Object.keys(statuses) as (keyof typeof statuses)[]).map((key) => (
          <button type="button" key={key} data-state={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
            <span>{statuses[key]}</span>
            <strong>{key === 'all' ? items.length : items.filter((item) => groupOf(item) === key).length}</strong>
          </button>
        ))}
      </fieldset>
      <div class="vault-toolbar">
        <input
          type="search"
          value={search}
          onInput={(event) => setSearch(event.currentTarget.value)}
          placeholder="Find a collection or base URL"
          aria-label="Search collections"
        />
        <span class="meta" role="status">
          {visible.length} of {total} collections
        </span>
      </div>
      {!visible.length ? (
        <p role="status" class="empty-state">
          No matching collections. Try another name or status.
        </p>
      ) : null}
      {visible.map((item) => (
        <div key={item.id} class="vault-item">
          <div class="vault-info">
            <div class="actions">
              <a href={collectionUrl(item.id)} class="vault-name">
                <Icon name="library" /> {item.name}
              </a>
              <Status tone={connectionTone(item.status, item.enabled)}>{connectionLabel(item)}</Status>
            </div>
            <code>{item.url}</code>
            <span class="meta">
              Updated <Time value={item.updatedAt} now={now} />
            </span>
          </div>
          <div class="actions vault-shortcuts">
            <a href={collectionUrl(item.id, 'environments')} aria-label={`Environments for ${item.name}`}>
              <Icon name="connections" /> Environments
            </a>
            <a href={collectionUrl(item.id, 'credentials')} aria-label={`Credentials and secrets for ${item.name}`}>
              <Icon name="approvals" /> Credentials &amp; secrets
            </a>
          </div>
        </div>
      ))}
    </>
  );
}

const stateTone = (state: string): Tone =>
  state === 'active' ? 'ok' : state === 'quarantined' ? 'warn' : state === 'stale' ? 'error' : 'unknown';

export function OperationList({
  id,
  data,
  tools,
  busy,
  offset,
  page,
  open,
  approve,
}: {
  id: string;
  data: unknown;
  tools: unknown;
  busy: boolean;
  offset: number;
  page: (offset: number) => void;
  open: (draft: Draft) => void;
  approve: (row: OperationRow) => void;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const view = readOperations(data, tools);
  const rows = view.items.filter(
    (row) =>
      (filter === 'all' || row.state === filter) &&
      `${row.name} ${row.method} ${row.path}`.toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <>
      {view.items.length ? (
        <div class="vault-toolbar">
          <input
            type="search"
            value={search}
            onInput={(event) => setSearch(event.currentTarget.value)}
            placeholder="Find a name, method or path"
            aria-label="Search operations on this page"
          />
          <select aria-label="Review state" value={filter} onChange={(event) => setFilter(event.currentTarget.value)}>
            <option value="all">All states</option>
            <option value="active">Active</option>
            <option value="quarantined">Quarantined</option>
            <option value="stale">Stale</option>
            <option value="unknown">Unknown</option>
          </select>
          <span role="status" class="meta">
            {rows.length} of {view.items.length}{' '}
            {view.total && view.total > view.items.length ? `on this page · ${view.total} total` : 'shown'}
          </span>
        </div>
      ) : null}
      {!rows.length ? (
        <p class="empty-state">
          {view.items.length
            ? 'No matching endpoints on this page.'
            : 'No operations yet. Add an endpoint or import a definition.'}
        </p>
      ) : null}
      {rows.map((row) => {
        const original = definition(data, 'name', row.name);
        if (!original) return null;
        const params = Array.isArray(original.parameters) ? original.parameters : [];
        return (
          <div class="vault-item" key={row.name}>
            <div class="vault-info">
              <div class="actions">
                <code class="vault-method" data-method={row.method}>
                  {row.method}
                </code>
                <code>{row.path}</code>
                <Status tone={stateTone(row.state)}>{row.state}</Status>
              </div>
              <details class="vault-operation">
                <summary>
                  <strong>{row.name}</strong> · {row.risk} risk{original.protocol ? ' · GraphQL' : ''} · Request details
                </summary>
                {stringValue(original.description) ? <p>{stringValue(original.description)}</p> : null}
                <div class="meta">
                  {params.length} parameters · {object(original.body) ? 'JSON body' : 'No body'}
                </div>
                {params.map((item) => {
                  const param = object(item);
                  const name = stringValue(param?.name);
                  const location = stringValue(param?.in);
                  return (
                    <code key={`${name}:${location}`}>
                      {name} · {location} · {param?.required ? 'required' : 'optional'}
                    </code>
                  );
                })}
                {object(original.body)?.schema ? (
                  <pre>{JSON.stringify(object(original.body)?.schema, null, 2)}</pre>
                ) : null}
              </details>
            </div>
            <div class="actions">
              {row.fingerprint ? (
                <button type="button" disabled={busy} aria-label={`Approve ${row.name}`} onClick={() => approve(row)}>
                  Approve
                </button>
              ) : null}
              {!original.protocol ? (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Edit endpoint ${row.name}`}
                  onClick={() => open({ kind: 'operation', id, original })}
                >
                  Edit
                </button>
              ) : null}
              <button
                type="button"
                class="vault-danger"
                disabled={busy}
                aria-label={`Delete endpoint ${row.name}`}
                onClick={() => open({ kind: 'operation', id, original, remove: true })}
              >
                Delete
              </button>
            </div>
          </div>
        );
      })}
      {offset > 0 || view.nextOffset !== null ? (
        <nav class="filters" aria-label="Endpoint pages">
          {offset > 0 ? (
            <button type="button" disabled={busy} onClick={() => page(Math.max(0, offset - 100))}>
              Previous page
            </button>
          ) : null}
          {view.nextOffset !== null ? (
            <button type="button" disabled={busy} onClick={() => page(view.nextOffset ?? 0)}>
              Next page
            </button>
          ) : null}
        </nav>
      ) : null}
      {view.dropped ? <p class="meta">{view.dropped} operations could not be read by this console version.</p> : null}
    </>
  );
}
