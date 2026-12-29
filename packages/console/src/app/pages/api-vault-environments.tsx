import { type Draft, definition } from '../api-vault-draft.js';
import { type EnvironmentRow, ownsCredential, readEnvironments } from '../api-vault-views.js';
import { OverflowMenu, Status } from '../components.js';
import { collectionUrl } from './api-vault-browser.js';

export const policyLabels: Record<string, string> = {
  inherit: 'Use collection policy',
  approve: 'Ask before calls',
  deny: 'Block calls',
  allow: 'Automatic calls',
};

export function CredentialState({ row, inherited }: { row: EnvironmentRow; inherited: boolean }) {
  if (row.needsCredential) return <Status tone="warn">Host changed</Status>;
  if (row.authRequired) return <Status tone="warn">Sign-in required</Status>;
  if (ownsCredential(row)) {
    return row.hasCredential ? <Status tone="ok">Sealed</Status> : <Status tone="warn">Key required</Status>;
  }
  if (!row.secretRef.startsWith('connection:')) return <Status tone="unknown">Unknown</Status>;
  return inherited ? <Status tone="ok">Inherited</Status> : <Status tone="unknown">No credential</Status>;
}

export function VaultEnvironments({
  id,
  data,
  authType,
  busy,
  open,
}: {
  id: string;
  data: unknown;
  authType: string;
  busy: boolean;
  open: (draft: Draft) => void;
}) {
  const { items, dropped } = readEnvironments(data);
  const inherited = authType !== 'none';
  return (
    <>
      {!items.length ? <p class="empty-state">No environments. Add one to choose where calls go.</p> : null}
      {items.length ? (
        <div class="vault-bleed">
          <table class="vault-table">
            <caption class="visually-hidden">Environments</caption>
            <thead>
              <tr>
                <th scope="col">Environment</th>
                <th scope="col">Call policy</th>
                <th scope="col">Credential</th>
                <th scope="col">Variables</th>
                <th scope="col">
                  <span class="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => {
                const original = definition(data, 'id', row.id);
                if (!original) return null;
                return (
                  <tr key={row.id}>
                    <td>
                      <strong>{row.name}</strong> {row.active ? <span class="vault-tag">Active</span> : null}
                      <code class="vault-url">{row.baseUrl}</code>
                    </td>
                    <td>{policyLabels[row.invoke] ?? row.invoke}</td>
                    <td>
                      <CredentialState row={row} inherited={inherited} />
                      {row.needsCredential ? (
                        <span class="meta vault-note">
                          The stored key belongs to another host and will not be sent here.
                        </span>
                      ) : null}
                    </td>
                    <td>{row.variableNames.length ? <code>{row.variableNames.join(', ')}</code> : null}</td>
                    <td>
                      <div class="vault-actions">
                        {(() => {
                          const needsKey = row.needsCredential || (ownsCredential(row) && !row.hasCredential);
                          const primary = needsKey ? 'credential' : row.active ? 'edit' : 'activate';
                          const activate = !row.active ? (
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={`Activate ${row.name}`}
                              onClick={() => open({ kind: 'activate', id, original })}
                            >
                              Make active
                            </button>
                          ) : null;
                          const edit = (
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={`Edit environment ${row.name}`}
                              onClick={() => open({ kind: 'environment', id, original })}
                            >
                              Edit
                            </button>
                          );
                          return (
                            <>
                              {primary === 'credential' ? (
                                <a
                                  href={collectionUrl(id, 'credentials')}
                                  aria-label={`Set a credential for ${row.name}`}
                                >
                                  Set credential
                                </a>
                              ) : primary === 'edit' ? (
                                edit
                              ) : (
                                activate
                              )}
                              <OverflowMenu label={`More actions for ${row.name}`}>
                                {primary !== 'activate' ? activate : null}
                                {primary !== 'edit' ? edit : null}
                                <button
                                  type="button"
                                  disabled={busy}
                                  aria-label={`Duplicate environment ${row.name}`}
                                  onClick={() => open({ kind: 'duplicate', id, original })}
                                >
                                  Duplicate
                                </button>
                                {!row.active ? (
                                  <button
                                    type="button"
                                    class="vault-danger"
                                    disabled={busy}
                                    aria-label={`Delete environment ${row.name}`}
                                    onClick={() => open({ kind: 'environment', id, original, remove: true })}
                                  >
                                    Delete
                                  </button>
                                ) : null}
                              </OverflowMenu>
                            </>
                          );
                        })()}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      {dropped ? <p class="notice notice-warn">{dropped} environments could not be read.</p> : null}
    </>
  );
}
