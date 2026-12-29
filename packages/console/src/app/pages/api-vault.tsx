import '../../styles/api-vault.css';
import { useState } from 'preact/hooks';
import { type Draft, object, stringValue } from '../api-vault-draft.js';
import { FailureNotice, Locked, RefreshButton, Resource, useNow } from '../components.js';
import { holds } from '../format.js';
import { Icon } from '../icons.js';
import { href, navigate, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { CollectionList } from './api-vault-browser.js';
import { VaultEditor } from './api-vault-editor.js';
import { OffNotice } from './api-vault-off.js';
import { PAGE_SIZE, pageOffset } from './connections.js';

export { ApiCollectionPage } from './api-vault-collection.js';

const MANAGE = 'mcp:manage';

/**
 * The flag probe: the history route is mounted only with API_VAULT_ENABLED, so a 404 "No such route"
 * (read as `unavailable`) means API Vault is off on this gateway.
 */
function useApiVaultProbe(enabled: boolean) {
  const { client } = useConsole();
  return useResource(enabled ? () => client.get('GET /api-history', {}, { limit: 1, fields: 'id' }) : null, [enabled]);
}

/** The REST collections (API Vault): REST connections whose tools are their stored operations. */
export function ApiVaultPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const [draft, setDraft] = useState<Draft | null>(null);
  const offset = pageOffset(query, 'offset');
  const probe = useApiVaultProbe(manage);
  const list = useResource(
    manage ? () => client.get('GET /connections', {}, { kind: 'rest', limit: PAGE_SIZE, offset }) : null,
    [manage, offset],
  );
  if (!manage) {
    return (
      <>
        <h1>API Vault</h1>
        <Locked scope={MANAGE} what="REST collections" />
      </>
    );
  }
  const off = probe.result && !probe.result.ok && probe.result.status === 404;
  return (
    <>
      <div class="panel-head">
        <h1>API Vault</h1>
        <RefreshButton
          busy={list.loading || probe.loading}
          onClick={() => {
            list.reload();
            probe.reload();
          }}
        />
        {!off && probe.result?.ok ? (
          <div class="actions">
            <button type="button" onClick={() => setDraft({ kind: 'import' })}>
              <Icon name="export" /> Import
            </button>
            <button class="primary" type="button" onClick={() => setDraft({ kind: 'create' })}>
              New collection
            </button>
          </div>
        ) : null}
      </div>
      {probe.result && !probe.result.ok && !off ? (
        <FailureNotice failure={probe.result} onRetry={probe.reload} />
      ) : null}
      {off ? (
        <OffNotice />
      ) : (
        <section aria-label="REST collections" id="collections">
          {draft ? (
            <VaultEditor
              draft={draft}
              close={() => setDraft(null)}
              saved={(data) => {
                setDraft(null);
                const id = stringValue(object(object(data)?.connection)?.id);
                if (id) navigate(href(`/api-vault/${segment(id)}`));
                else list.reload();
              }}
            />
          ) : null}
          <Resource state={list} now={now} label="collections">
            {(data) => (
              <>
                <CollectionList items={data.items} total={data.total} now={now} />
                {offset > 0 || data.nextOffset !== null ? (
                  <nav aria-label="Collection pages" class="vault-pages">
                    {offset > 0 ? (
                      <a class="button" href={href('/api-vault', { offset: String(Math.max(0, offset - PAGE_SIZE)) })}>
                        Previous page
                      </a>
                    ) : null}
                    {data.nextOffset !== null ? (
                      <a class="button" href={href('/api-vault', { offset: String(data.nextOffset) })}>
                        Next page
                      </a>
                    ) : null}
                  </nav>
                ) : null}
              </>
            )}
          </Resource>
        </section>
      )}
    </>
  );
}
