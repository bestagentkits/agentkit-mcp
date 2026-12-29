import type { SkillInstallationView } from '@agentkit-mcp/core/console-api';
import { Locked, RefreshButton, Resource, useNow } from '../components.js';
import { holds } from '../format.js';
import { href, navigate } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { KitSkills } from './kit-skills.js';
import { CatalogCards } from './skill-cards.js';
import { LIBRARY, LibraryCards, readLibrary, STORE } from './skill-library.js';
import { SkillRelease } from './skill-release.js';

type Props = { query: URLSearchParams };

export function SkillStorePage({ query }: Props) {
  return <Skills query={query} store />;
}

export function MySkillsPage({ query }: Props) {
  return <Skills query={query} store={false} />;
}

function Skills({ query, store }: Props & { store: boolean }) {
  const { client, session } = useConsole();
  const manage = holds(session.scopes, 'mcp:manage');
  const readOnly = holds(session.scopes, 'mcp:invoke');
  const now = useNow();
  const library = useResource(manage ? () => readLibrary(client) : null, [manage]);
  const title = store ? 'Skill Store' : 'My Skills';
  if (!manage)
    return (
      <>
        <h1>{title}</h1>
        <Locked scope="mcp:manage" what="Your skill library" />
      </>
    );
  return (
    <>
      <div class="panel-head">
        <h1>{title}</h1>
        <a href={href(store ? LIBRARY : STORE)} class="button">
          {store ? 'My Skills' : 'Browse Skill Store'}
        </a>
        {!store && <RefreshButton busy={library.loading} onClick={library.reload} />}
      </div>
      <p class="meta">
        {store
          ? 'Discover public skills on SkillX. Only a verified release can be installed.'
          : 'Enabled skills are available to your own MCP sessions. Refresh the skill list in your host after a change.'}
      </p>
      {readOnly && (
        <p class="notice notice-warn">Read only. To change your library, sign in with mcp:manage without mcp:invoke.</p>
      )}
      {!store && <KitSkills readOnly={readOnly} />}
      {!store && session.sharedSkills && (
        <details class="panel">
          <summary>Gateway examples and operator packages</summary>
          <h2>Gateway examples</h2>
          <p>Included with Node and Worker gateways. Custom providers may serve a different set.</p>
          <ul>
            {session.sharedSkills.builtin.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
          <h2>Operator-provided</h2>
          {session.sharedSkills.configured.length ? (
            <>
              <p>Configured packages. Availability depends on successful registry verification.</p>
              <ul>
                {session.sharedSkills.configured.map((pin) => (
                  <li key={pin}>{pin}</li>
                ))}
              </ul>
            </>
          ) : (
            <p>No operator packages configured.</p>
          )}
        </details>
      )}
      {!store && <h2>Installed from SkillX</h2>}
      {library.result && !library.result.ok && library.result.code === 'skill_library_unavailable' ? (
        <p class="notice">
          The skill library is turned off on this gateway. The operator can enable SKILL_LIBRARY_ENABLED.
        </p>
      ) : (
        <Resource state={library} now={now} label="your skill library">
          {(skills) => {
            const props = {
              query,
              skills,
              locked: readOnly || library.loading || !library.result?.ok,
              reload: library.reload,
            };
            return store ? (
              <Store
                key={JSON.stringify([query.get('identity'), query.get('version'), query.get('q'), query.get('cursor')])}
                {...props}
              />
            ) : (
              <LibraryCards {...props} />
            );
          }}
        </Resource>
      )}
    </>
  );
}

export function searchLink(input: string) {
  const term = input.trim();
  if (term.startsWith('@') && term.includes('/')) {
    const at = term.lastIndexOf('@');
    return href(STORE, at > 0 ? { identity: term.slice(0, at), version: term.slice(at + 1) } : { identity: term });
  }
  return href(STORE, {
    q: term
      .replace(/^@/, '')
      .toLowerCase()
      .replace(/[-_\s]+/g, ' ')
      .trim(),
  });
}

function Store({
  query,
  skills,
  locked,
  reload,
}: Props & { skills: SkillInstallationView[]; locked: boolean; reload: () => void }) {
  const { client } = useConsole();
  const now = useNow();
  const identity = query.get('identity');
  const version = query.get('version');
  const q = query.get('q') ?? '';
  const cursor = query.get('cursor') ?? '';
  const filter = query.get('filter') ?? '';
  const catalog = useResource(
    () => client.skillCatalog(identity ? { identity, version } : { q, cursor }),
    [identity, version, q, cursor],
  );
  return (
    <>
      <form
        class="filters"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(searchLink(String(new FormData(e.currentTarget).get('search'))));
        }}
      >
        <label>
          Search SkillX
          <input
            name="search"
            type="search"
            maxLength={195}
            placeholder="Keywords or @publisher/skill"
            value={identity ? identity + (version ? `@${version}` : '') : q}
          />
        </label>
        <button type="submit">Search</button>
        <RefreshButton
          busy={catalog.loading || locked}
          onClick={() => {
            catalog.reload();
            reload();
          }}
        />
        {identity || q || cursor ? <a href={href(STORE)}>Browse all</a> : null}
      </form>
      <p class="meta">
        Keywords are sent to SkillX. To check a release directly, use @publisher/skill or @publisher/skill@1.2.0.
      </p>
      {catalog.result && !catalog.result.ok && catalog.result.code === 'entitlement_required' ? (
        <p class="notice notice-warn">{catalog.result.message}</p>
      ) : (
        <Resource state={catalog} now={now} label="SkillX">
          {(data) =>
            data.candidates ? (
              <section class="panel">
                <h2>Choose a release</h2>
                <p>No stable release is published. Verify a specific version before installing.</p>
                <div class="filters">
                  {data.candidates.map((v) => (
                    <a key={v} href={href(STORE, { identity: identity || undefined, version: v })}>
                      {v}
                    </a>
                  ))}
                </div>
              </section>
            ) : data.release ? (
              <SkillRelease
                release={data.release}
                installed={skills.find((s) => s.identity === identity)}
                locked={locked || catalog.loading || !catalog.result?.ok}
                reload={reload}
                query={query}
              />
            ) : (
              <CatalogCards
                params={query}
                listing={query.get('listing')}
                data={data}
                q={q}
                filter={filter}
                cursor={cursor}
                skills={skills}
              />
            )
          }
        </Resource>
      )}
    </>
  );
}
