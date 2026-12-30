import type { SkillInstallationView as Skill } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient } from '../api.js';
import { ChangeOutcome, KeyValues, Time, useNow } from '../components.js';
import { Dismissable } from '../dismiss.js';
import { href, navigate } from '../router.js';
import { useChange, useConsole } from '../state.js';

export const STORE = '/skills/store';
export const LIBRARY = '/skills/library';

export async function readLibrary(client: ConsoleClient): Promise<ApiResult<Skill[]>> {
  const items: Skill[] = [];
  let offset = 0;
  for (;;) {
    const page = await client.get('GET /skills/library', {}, { limit: 100, offset });
    if (!page.ok) return page;
    items.push(...page.data.items);
    if (page.data.nextOffset === null) return { ...page, data: items };
    offset = page.data.nextOffset;
  }
}

export function skillPath(identity: string) {
  const [publisher = '', slug = ''] = identity.slice(1).split('/');
  return { publisher, slug };
}

export function LibraryCards({
  skills,
  query,
  locked,
  reload,
}: {
  skills: Skill[];
  query: URLSearchParams;
  locked: boolean;
  reload: () => void;
}) {
  const { client } = useConsole();
  const now = useNow();
  const change = useChange();
  const [remove, setRemove] = useState<Skill | null>(null);
  const q = query.get('q') ?? '';
  const status = query.get('status') ?? '';
  const visible = skills.filter(
    (s) => s.identity.includes(q.toLowerCase()) && (!status || status === (s.enabled ? 'enabled' : 'disabled')),
  );
  const disabled = locked || !!change.busy;
  async function apply(label: string, action: () => Promise<ApiResult<unknown>>) {
    setRemove(null);
    if (await change.run(label, action)) reload();
  }
  return (
    <>
      <form
        class="filters"
        onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          navigate(
            href(LIBRARY, {
              view: 'installed',
              q: String(form.get('q')).trim(),
              status: String(form.get('status')),
            }),
          );
        }}
      >
        <label class="field">
          Find installed skills
          <input name="q" type="search" value={q} placeholder="Publisher or skill" />
        </label>
        <label class="field">
          Status
          <select name="status" value={status}>
            <option value="">All skills</option>
            <option value="enabled">Enabled</option>
            <option value="disabled">Disabled</option>
          </select>
        </label>
        <button type="submit">Filter</button>
        {q || status ? <a href={href(LIBRARY, { view: 'installed' })}>Clear filters</a> : null}
      </form>
      {change.last && <ChangeOutcome {...change.last} success={() => <>{change.last?.label} completed.</>} />}
      {!visible.length && (
        <p class="notice">
          {skills.length ? (
            'No skills match these filters.'
          ) : (
            <span>
              Your library is empty. <a href={href(STORE)}>Browse the Skill Store</a> to install your first skill.
            </span>
          )}
        </p>
      )}
      <ul class="rows library-rows">
        {visible.map((skill) => {
          const { identity, enabled, version, revision, previous } = skill;
          const path = skillPath(identity);
          return (
            <li key={identity}>
              <div class="row-main">
                <h3 class="row-title">{identity}</h3>
                <p class="row-sub">
                  {enabled ? 'Enabled' : 'Disabled'} · v{version} · Revision {revision} · <code>{skill.uri}</code>
                </p>
              </div>
              <input
                type="checkbox"
                role="switch"
                class="switch"
                checked={enabled}
                aria-checked={enabled}
                disabled={disabled}
                aria-label={`${identity} enabled`}
                onChange={() =>
                  apply(`${enabled ? 'Disable' : 'Enable'} ${identity}`, () =>
                    client.patch('PATCH /skills/library/{publisher}/{slug}', path, { revision, enabled: !enabled }),
                  )
                }
              />
              <details>
                <summary>Release history and digest</summary>
                <KeyValues
                  items={[
                    ['Installed', <Time value={skill.installedAt} now={now} />],
                    ['Updated', <Time value={skill.updatedAt} now={now} />],
                    ['Pinned digest', <code>{skill.releaseDigest}</code>],
                  ]}
                />
                {previous.length ? (
                  <ol>
                    {previous.map((pin) => (
                      <li key={pin.releaseDigest}>
                        v{pin.version} <code>{pin.releaseDigest}</code>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p>No earlier versions.</p>
                )}
              </details>
              <div class="filters">
                <a class="button" href={href(STORE, { identity })}>
                  Check for updates
                </a>
                {previous[0] && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      apply(`Roll back ${identity}`, () =>
                        client.post('POST /skills/library/{publisher}/{slug}/rollback', path, { revision }),
                      )
                    }
                  >
                    Roll back to v{previous[0].version}
                  </button>
                )}
                <button type="button" disabled={disabled} onClick={() => setRemove(skill)}>
                  Remove
                </button>
              </div>
              {remove?.identity === identity && remove.revision === revision && (
                <Dismissable tag="div" class="notice notice-warn" onDismiss={() => setRemove(null)}>
                  Remove {identity} and its rollback history from your library?
                  <div class="filters">
                    <button type="button" onClick={() => setRemove(null)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        apply(`Remove ${identity}`, () =>
                          client.del('DELETE /skills/library/{publisher}/{slug}', path, { revision }),
                        )
                      }
                    >
                      Confirm removal
                    </button>
                  </div>
                </Dismissable>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
