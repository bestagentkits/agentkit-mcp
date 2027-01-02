import type { SkillInstallationView } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { Locked, RefreshButton, Resource, useNow } from '../components.js';
import { holds } from '../format.js';
import { outageOf, Section } from '../outage.js';
import { href, navigate } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { CoreView, coreSummary, KitMessages, type KitState, KitView, kitName, useKitSkills } from './kit-skills.js';
import { CatalogCards } from './skill-cards.js';
import { LIBRARY, LibraryCards, readLibrary, STORE } from './skill-library.js';
import { SkillRelease } from './skill-release.js';
import { readUploads, UploadedSkills } from './skill-uploads.js';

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
  const kits = useKitSkills(manage && !store, readOnly);
  const uploads = useResource(manage && !store ? () => readUploads(client) : null, [manage, store]);
  const title = store ? 'Skill Store' : 'Skills';
  const kitsRead = { result: kits.result, reload: kits.refresh };
  const outage = outageOf([library, kitsRead]);
  if (!manage)
    return (
      <>
        <h1>{title}</h1>
        <Locked scope="mcp:manage" what="Your skill library" />
      </>
    );
  const skillx = (
    <>
      {library.result && !library.result.ok && library.result.code === 'skill_library_unavailable' ? (
        <div class="notice">
          <span>The skill library is not turned on for this gateway.</span>
          <details class="meta">
            <summary>Details</summary>
            Setting: <code>SKILL_LIBRARY_ENABLED</code>
          </details>
        </div>
      ) : (
        <Section outage={outage} state={library} now={now} label="your skill library">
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
        </Section>
      )}
    </>
  );
  return (
    <>
      <div class="panel-head">
        {store && (
          <p class="crumbs">
            <a href={href(LIBRARY)}>Skills</a>
            <span aria-hidden="true">›</span>
          </p>
        )}
        <h1>{title}</h1>
        {!store && uploads.result?.ok !== false && (
          <a class="button" href={href(LIBRARY, { view: 'uploaded' })}>
            Upload skills
          </a>
        )}
        {!store && !kits.off && (
          <button type="button" disabled={kits.busy} onClick={kits.refresh}>
            Check purchases
          </button>
        )}
      </div>
      {readOnly && (
        <p class="notice notice-warn">Read only. To change your library, sign in with mcp:manage without mcp:invoke.</p>
      )}
      {outage.notices}
      {store ? (
        skillx
      ) : (
        <SkillViews
          query={query}
          kits={outage.covers(kitsRead) ? { ...kits, result: undefined } : kits}
          library={library.last?.data}
          libraryFailed={library.result?.ok === false}
          reloadLibrary={library.reload}
          uploads={uploads.last?.data}
          uploadedView={
            uploads.last ? (
              <UploadedSkills query={query} skills={uploads.last.data} locked={readOnly} reload={uploads.reload} />
            ) : (
              <Resource state={uploads} now={now} label="your uploads">
                {() => null}
              </Resource>
            )
          }
        >
          {skillx}
        </SkillViews>
      )}
    </>
  );
}

/**
 * The group the page opens on: the first one with something in it, so nobody lands on an empty list.
 * Empty until the answers that decide it have arrived.
 */
export function firstGroup(groups: {
  kits: readonly { kit: string; skills: readonly unknown[] }[];
  kitsRead: boolean;
  installed: number | undefined;
  libraryFailed: boolean;
  core: number;
  examples: number;
}): string {
  const kit = groups.kits.find((entry) => entry.skills.length > 0) ?? groups.kits[0];
  if (kit) return `kit:${kit.kit}`;
  if (groups.libraryFailed) return 'installed';
  if (!groups.kitsRead) return '';
  if (groups.core > 0) return 'core';
  if (groups.installed === undefined) return '';
  if (groups.installed > 0) return 'installed';
  return groups.examples > 0 ? 'examples' : 'installed';
}

/** The kits on the left, the skills of the chosen one on the right. */
function SkillViews({
  query,
  kits,
  library,
  libraryFailed,
  reloadLibrary,
  uploads,
  uploadedView,
  children,
}: {
  query: URLSearchParams;
  kits: KitState;
  library: SkillInstallationView[] | undefined;
  libraryFailed: boolean;
  reloadLibrary: () => void;
  uploads: readonly unknown[] | undefined;
  uploadedView: ComponentChildren;
  children: ComponentChildren;
}) {
  const { session } = useConsole();
  const shared = session.sharedSkills;
  const owned = kits.kits.filter((kit) => kit.kit !== 'core');
  const { core } = coreSummary(kits.kits);
  const chosen =
    query.get('view') ??
    (query.get('q') || query.get('status')
      ? 'installed'
      : firstGroup({
          kits: owned,
          kitsRead: !!kits.result,
          installed: library?.length,
          libraryFailed,
          core: core.length,
          examples: shared ? shared.builtin.length + shared.configured.length : 0,
        }));
  const kit = owned.find((entry) => chosen === `kit:${entry.kit}`);
  const view = chosen.startsWith('kit:') && !kit ? 'installed' : chosen;
  const link = (id: string, label: string, note: string) => (
    <li key={id}>
      <a href={href(LIBRARY, { view: id })} aria-current={view === id ? 'page' : undefined}>
        <span>{label}</span> <span class="skill-note">{note}</span>
      </a>
    </li>
  );
  const installedOf = (entry: (typeof owned)[number]) =>
    entry.state === 'renewal_required'
      ? 'Renew'
      : entry.state === 'unpublished'
        ? 'Not published'
        : `${entry.skills.filter((s) => s.selected).length} of ${entry.skills.length}`;
  return (
    <div class="with-list">
      <nav class="skill-nav" aria-label="Skill groups">
        {owned.length > 0 && (
          <>
            <h2>Your kits</h2>
            <ul>{owned.map((entry) => link(`kit:${entry.kit}`, kitName(entry.kit), installedOf(entry)))}</ul>
          </>
        )}
        <h2>Yours</h2>
        <ul>{link('uploaded', 'Your uploads', uploads ? String(uploads.length) : '')}</ul>
        <h2>Everyone</h2>
        <ul>
          {link('core', 'AgentKit Core', kits.data ? `${core.filter((c) => c.skill.selected).length} installed` : '')}
          {shared && link('examples', 'Gateway examples', String(shared.builtin.length + shared.configured.length))}
        </ul>
        <h2>From SkillX</h2>
        <ul>{link('installed', 'Installed', library ? String(library.length) : '')}</ul>
      </nav>
      <div class="skill-view">
        <KitMessages state={kits} />
        {kit && view !== 'installed' ? <KitView kit={kit} state={kits} /> : null}
        {view === 'uploaded' ? uploadedView : null}
        {view === 'core' ? <CoreView state={kits} /> : null}
        {view === 'examples' && shared ? (
          <section aria-label="Gateway examples and operator packages">
            <h2>Gateway examples</h2>
            <p>Included with Node and Worker gateways. Custom providers may serve a different set.</p>
            <ul class="kit-skills-list">
              {shared.builtin.map((name) => (
                <li key={name} class="kit-skill-row">
                  <span class="kit-skill-name">{name}</span>
                </li>
              ))}
            </ul>
            <h2>Operator-provided</h2>
            {shared.configured.length ? (
              <>
                <p>Configured packages. Availability depends on successful registry verification.</p>
                <ul class="kit-skills-list">
                  {shared.configured.map((pin) => (
                    <li key={pin} class="kit-skill-row">
                      <span class="kit-skill-name">{pin}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p>No operator packages configured.</p>
            )}
          </section>
        ) : null}
        {view === 'installed' ? (
          <section aria-labelledby="installed-title">
            <div class="kit-head">
              <div>
                <h2 id="installed-title">Installed from SkillX</h2>
                <p class="meta">
                  Enabled skills are available to your own MCP sessions. Refresh the skill list in your host after a
                  change.
                </p>
              </div>
              <button type="button" onClick={reloadLibrary}>
                Refresh
              </button>
            </div>
            {children}
          </section>
        ) : null}
      </div>
    </div>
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

/** What the catalog answers when SkillX does not give a usable listing. */
const UNREACHABLE = new Set(['registry_unavailable', 'not_found', 'release_unusable']);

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
  const browsing = !identity && !q && !cursor;
  const catalog = useResource(
    () => client.skillCatalog(identity ? { identity, version } : { q, cursor }),
    [identity, version, q, cursor],
  );
  return (
    <>
      {!identity && <p class="store-lead">Public skills on SkillX. Only a verified release can be installed.</p>}
      <form
        class="store-search"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(searchLink(String(new FormData(e.currentTarget).get('search'))));
        }}
      >
        <label>
          <span class="visually-hidden">Search SkillX</span>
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
      ) : catalog.result && !catalog.result.ok && browsing && UNREACHABLE.has(catalog.result.code) ? (
        // Nothing was typed, so the gateway's advice about a package name would not apply.
        <div class="notice notice-warn" role="status">
          <strong title={catalog.result.code}>The skill registry cannot be reached right now.</strong>
          <div>There is nothing to browse until it answers.</div>
          <button type="button" onClick={catalog.reload}>
            Retry
          </button>
        </div>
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
