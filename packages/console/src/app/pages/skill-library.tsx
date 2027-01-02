import type { SkillInstallationView as Skill } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient } from '../api.js';
import { ChangeOutcome, KeyValues, Resource, Time, useNow } from '../components.js';
import { Dismissable } from '../dismiss.js';
import { href, navigate } from '../router.js';
import { fileCount, fileSize } from '../skill-files.js';
import { useChange, useConsole, useResource } from '../state.js';
import { DownloadButtons, SkillDetail } from './skill-detail.js';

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

/** One installed package: its release details and readable files. */
export function InstalledDetail({ skill, query }: { skill: Skill; query: URLSearchParams }) {
  const { client } = useConsole();
  const now = useNow();
  const path = skillPath(skill.identity);
  const detail = useResource(
    () => client.get('GET /skills/library/{publisher}/{slug}/files', path),
    [skill.identity, skill.releaseDigest],
  );
  return (
    <Resource state={detail} now={now} label={skill.identity}>
      {(release) => (
        <SkillDetail
          view="installed"
          skill={skill.identity}
          title={skill.identity}
          description={release.description}
          facts={[
            ['Version', skill.version],
            ['Channel', release.channel],
            ['Released', release.createdAt],
            ['Size', `${fileSize(release.size)} in ${fileCount(release.fileCount)}`],
            ['Source', release.sourceRepo ?? 'Not stated'],
            ...(release.scripts ? ([['Download', "Leaves out this package's scripts"]] as [string, string][]) : []),
            ['Status', skill.enabled ? 'Enabled' : 'Disabled'],
            ['Installed', <Time value={skill.installedAt} now={now} />],
            ['Pinned digest', <code>{skill.releaseDigest}</code>],
            ['Address', <code>{skill.uri}</code>],
          ]}
          metadata={release.metadata}
          files={release.files}
          file={query.get('file')}
          read={(file) => client.get('GET /skills/library/{publisher}/{slug}/file', path, { path: file })}
          actions={<DownloadButtons name={path.slug} read={() => client.skillArchive(path)} />}
        />
      )}
    </Resource>
  );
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
  const opened = skills.find((s) => s.identity === query.get('skill'));
  async function apply(label: string, action: () => Promise<ApiResult<unknown>>) {
    setRemove(null);
    if (await change.run(label, action)) reload();
  }
  if (opened) return <InstalledDetail skill={opened} query={query} />;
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
                {skill.description && <p class="row-sub">{skill.description}</p>}
                <p class="row-sub">
                  {enabled ? 'Enabled' : 'Disabled'} · v{version}
                  {skill.fileCount ? ` · ${fileCount(skill.fileCount)} · ${fileSize(skill.size ?? 0)}` : ''} · Revision{' '}
                  {revision} · <code>{skill.uri}</code>
                  {skill.scripts ? ' · Downloads leave out scripts' : ''}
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
                <a class="button" href={href(LIBRARY, { view: 'installed', skill: identity })}>
                  View files
                </a>
                <DownloadButtons name={path.slug} read={() => client.skillArchive(path)} />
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
