import type { ConnectionView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { Status, Time } from '../components.js';
import { connectionTone } from '../format.js';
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

/** A word the gateway reports, as a label starts. */
export const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

export const connectionLabel = (item: ConnectionView) =>
  !item.enabled ? 'Disabled' : item.status === 'auth_required' ? 'Sign-in required' : capitalized(item.status);

/** The mark of the header actions that make something new. */
export function PlusIcon() {
  return (
    <svg
      class="icon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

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
      <div class="vault-bar">
        <fieldset class="pills" aria-label="Filter by collection status">
          {(Object.keys(statuses) as (keyof typeof statuses)[]).map((key) => (
            <button
              type="button"
              key={key}
              data-state={key}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {statuses[key]}
              <span class="vault-count">
                {key === 'all' ? items.length : items.filter((item) => groupOf(item) === key).length}
              </span>
            </button>
          ))}
        </fieldset>
        <label class="vault-search">
          <Icon name="search" />
          <input
            type="search"
            value={search}
            onInput={(event) => setSearch(event.currentTarget.value)}
            placeholder="Find a collection or base URL"
            aria-label="Search collections"
          />
        </label>
      </div>
      {!visible.length ? (
        <p role="status" class="empty-state">
          No matching collections. Try another name or status.
        </p>
      ) : (
        <div class="vault-bleed">
          <table class="vault-table">
            <caption class="visually-hidden">REST collections</caption>
            <thead>
              <tr>
                <th scope="col">Collection</th>
                <th scope="col">Status</th>
                <th scope="col">Updated</th>
                <th scope="col">
                  <span class="visually-hidden">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((item) => (
                <tr key={item.id}>
                  <td>
                    <div class="vault-collection">
                      <span class="row-icon" aria-hidden="true">
                        {item.name.slice(0, 1).toUpperCase()}
                      </span>
                      <div>
                        <a href={collectionUrl(item.id)} class="vault-name">
                          {item.name}
                        </a>
                        <code class="vault-url">{item.url}</code>
                      </div>
                    </div>
                  </td>
                  <td>
                    <Status tone={connectionTone(item.status, item.enabled)}>{connectionLabel(item)}</Status>
                  </td>
                  <td>
                    <Time value={item.updatedAt} now={now} />
                  </td>
                  <td>
                    <div class="vault-shortcuts">
                      <a href={collectionUrl(item.id, 'environments')} aria-label={`Environments for ${item.name}`}>
                        Environments
                      </a>
                      <a
                        href={collectionUrl(item.id, 'credentials')}
                        aria-label={`Credentials and secrets for ${item.name}`}
                      >
                        Credentials
                      </a>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p class="meta vault-total" role="status">
        {visible.length} of {total} collections
      </p>
    </>
  );
}
