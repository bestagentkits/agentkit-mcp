import type { SkillCatalog, SkillInstallationView } from '@agentkit-mcp/core/console-api';
import { KeyValues, Panel, Status } from '../components.js';
import { href, navigate } from '../router.js';
import { STORE } from './skill-library.js';

export function CatalogCards({
  params,
  listing,
  data,
  q,
  filter,
  cursor,
  skills,
}: {
  params: URLSearchParams;
  listing: string | null;
  data: SkillCatalog;
  q: string;
  filter: string;
  cursor: string;
  skills: SkillInstallationView[];
}) {
  const category = params.get('category') ?? '';
  const sort = params.get('sort') ?? '';
  const state = { q, filter, cursor, category, sort };
  const categories = [...new Set(data.listings.map((hit) => hit.category).filter(Boolean))].sort();
  const detail = (identity: string) => href(STORE, { ...state, identity });
  if (listing) {
    const hit = data.listings.find((item) => item.slug === listing);
    return (
      <Panel title={hit?.name || listing} actions={<a href={href(STORE, state)}>Back to results</a>}>
        {!hit ? (
          <p class="notice">This listing is no longer in the results. Search again to refresh it.</p>
        ) : (
          <>
            <Status tone="unknown">Unverified listing</Status>
            <p>{hit.description}</p>
            <KeyValues
              items={[
                ['Author', hit.author || 'Unknown'],
                ['Listed version', hit.listedVersion || 'Not supplied'],
                ['Updated', hit.updatedAt || 'Not supplied'],
                ['Category', hit.category || 'Unknown'],
                ['Risk label', hit.riskLabel || 'Unknown'],
                ['Access', hit.paid ? 'Paid' : 'Free'],
              ]}
            />
            {hit.paid ? (
              <p>Paid skills require an entitlement and cannot be installed here.</p>
            ) : hit.identity ? (
              <a class="button" href={detail(hit.identity)}>
                Verify {hit.identity}
              </a>
            ) : (
              <p class="notice">
                No release identity supplied. Ask the publisher for the exact package name, then search for
                @publisher/skill.
              </p>
            )}
          </>
        )}
      </Panel>
    );
  }
  const starter = filter !== 'paid' && !category ? data.starter : undefined;
  const packages =
    filter === 'paid' || category ? [] : data.packages.filter((identity) => identity !== starter?.identity);
  const installed = skills.find((skill) => skill.identity === starter?.identity);
  const listings = data.listings.filter(
    (hit) => (!category || hit.category === category) && (!filter || (filter === 'paid' ? hit.paid : !hit.paid)),
  );
  if (sort === 'updated')
    listings.sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0));
  if (sort === 'name') listings.sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      {starter && (
        <Panel
          title="Try a public skill"
          actions={
            <a class="button" href={href(STORE, { ...state, ...starter })}>
              {installed?.version === starter.version ? 'View installed skill' : 'Review release'}
            </a>
          }
        >
          <div class="filters">
            <strong>{starter.identity}</strong>
            <Status tone="unknown">Beta · {starter.version}</Status>
            {installed && <Status tone="ok">Installed v{installed.version}</Status>}
            {data.packages.includes(starter.identity) && (
              <a href={detail(starter.identity)}>Check available releases</a>
            )}
          </div>
          <p>
            Turn a task into an implementation plan. Check the signature and preview the instructions before installing.
          </p>
        </Panel>
      )}
      {data.searchUnavailable ? (
        <p class="notice">SkillX search is unavailable. Retry with Refresh or check a release directly.</p>
      ) : (
        data.browseUnavailable && (
          <p class="notice">
            SkillX package browsing is unavailable. Keyword search and exact release checks are still available.
          </p>
        )
      )}
      {data.listings.length > 0 && (
        <div class="panel-head">
          <h2>{q ? `Results for “${q}”` : 'Code review picks'}</h2>
          <label>
            Category
            <select
              value={category}
              onChange={(e) => navigate(href(STORE, { ...state, category: e.currentTarget.value }))}
            >
              <option value="">All categories</option>
              {categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <label>
            Sort results
            <select value={sort} onChange={(e) => navigate(href(STORE, { ...state, sort: e.currentTarget.value }))}>
              <option value="">Relevance</option>
              <option value="name">Name</option>
              {data.listings.some((hit) => hit.updatedAt) && <option value="updated">Recently updated</option>}
            </select>
          </label>
          <label>
            Access
            <select value={filter} onChange={(e) => navigate(href(STORE, { ...state, filter: e.currentTarget.value }))}>
              <option value="">All listings</option>
              <option value="public">Free</option>
              <option value="paid">Paid</option>
            </select>
          </label>
        </div>
      )}
      {!listings.length && !packages.length && !starter && !data.searchUnavailable && (
        <p class="notice">No matches. Try another keyword or clear the filters.</p>
      )}
      <div class="market-grid">
        {packages.map((identity) => (
          <article class="market-card" key={`package:${identity}`}>
            <div class="market-meta">
              <Status tone="unknown">Public package</Status>
              {skills.some((s) => s.identity === identity) && <Status tone="ok">Installed</Status>}
            </div>
            <h2>{identity}</h2>
            <a href={detail(identity)}>Verify release</a>
          </article>
        ))}
        {listings.map((hit) => (
          <article class="market-card" key={`listing:${hit.slug}`}>
            <div class="market-meta">
              <Status tone="unknown">Unverified listing</Status>
              {hit.paid ? <Status tone="warn">Paid</Status> : hit.category}
            </div>
            <h3>
              <a href={href(STORE, { ...state, listing: hit.slug })}>{hit.name || hit.slug}</a>
            </h3>
            <p class="meta">
              {hit.author || 'Unknown author'} · Risk label: {hit.riskLabel || 'unknown'}
            </p>
            <p>{hit.description.length > 165 ? `${hit.description.slice(0, 162)}…` : hit.description}</p>
            {hit.paid ? (
              <p class="meta">Requires an entitlement. Paid installs are unavailable.</p>
            ) : hit.identity ? (
              <a href={detail(hit.identity)}>Verify {hit.identity}</a>
            ) : (
              <p class="meta">Listing only · No release identity</p>
            )}
          </article>
        ))}
      </div>
      {data.nextCursor && (
        <a class="button" href={href(STORE, { cursor: data.nextCursor })}>
          Next packages
        </a>
      )}
    </>
  );
}
