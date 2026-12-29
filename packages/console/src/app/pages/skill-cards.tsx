import type { SkillCatalog, SkillInstallationView } from '@agentkit-mcp/core/console-api';
import { DataTable, KeyValues, Panel, Status } from '../components.js';
import { Icon } from '../icons.js';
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
  const rows = [
    ...packages.map((identity) => ({ key: `package:${identity}`, identity, hit: undefined })),
    ...listings.map((hit) => ({ key: `listing:${hit.slug}`, identity: hit.identity ?? undefined, hit })),
  ];
  return (
    <>
      {starter && (
        <section class="store-starter" aria-label="Try a public skill">
          <span class="row-icon" aria-hidden="true">
            <Icon name="library" />
          </span>
          <div class="row-main">
            <p class="row-title">
              {starter.identity} <span class="meta">Beta, {starter.version}</span>{' '}
              {installed && <Status tone="ok">Installed v{installed.version}</Status>}
            </p>
            <p class="row-sub">
              Turn a task into an implementation plan. Check the signature and preview the instructions before
              installing.
            </p>
            {data.packages.includes(starter.identity) && (
              <a href={detail(starter.identity)}>Check available releases</a>
            )}
          </div>
          <a class="button" href={href(STORE, { ...state, ...starter })}>
            {installed?.version === starter.version ? 'View installed skill' : 'Review release'}
          </a>
        </section>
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
        <div class="store-filters">
          <h2>{q ? `Results for “${q}”` : 'Code review picks'}</h2>
          <select
            aria-label="Category"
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
          <select
            aria-label="Sort results"
            value={sort}
            onChange={(e) => navigate(href(STORE, { ...state, sort: e.currentTarget.value }))}
          >
            <option value="">Relevance</option>
            <option value="name">Name</option>
            {data.listings.some((hit) => hit.updatedAt) && <option value="updated">Recently updated</option>}
          </select>
          <select
            aria-label="Access"
            value={filter}
            onChange={(e) => navigate(href(STORE, { ...state, filter: e.currentTarget.value }))}
          >
            <option value="">Free and paid</option>
            <option value="public">Free</option>
            <option value="paid">Paid</option>
          </select>
        </div>
      )}
      {!listings.length && !packages.length && !starter && !data.searchUnavailable && (
        <p class="notice">No matches. Try another keyword or clear the filters.</p>
      )}
      {(packages.length > 0 || listings.length > 0) && (
        <div class="server-table store-table">
          <DataTable
            caption="Public packages and unverified listings"
            rows={rows}
            rowKey={(row) => row.key}
            empty="No matches."
            columns={[
              {
                header: 'Skill',
                render: ({ identity, hit }) => (
                  <span class="server-cell">
                    {hit ? (
                      <a href={href(STORE, { ...state, listing: hit.slug })}>{hit.name || hit.slug}</a>
                    ) : (
                      <strong>{identity}</strong>
                    )}
                    <span class="meta">
                      {hit
                        ? hit.description.length > 165
                          ? `${hit.description.slice(0, 162)}…`
                          : hit.description
                        : 'Public package'}
                    </span>
                  </span>
                ),
              },
              {
                header: 'Publisher',
                render: ({ identity, hit }) =>
                  hit ? hit.author || 'Unknown author' : <code>{identity?.split('/')[0]}</code>,
              },
              { header: 'Risk', render: ({ hit }) => (hit ? hit.riskLabel || 'unknown' : 'unknown') },
              { header: 'Access', render: ({ hit }) => (hit ? (hit.paid ? 'Paid' : 'Free') : 'Public') },
              {
                header: 'Action',
                render: ({ identity, hit }) =>
                  skills.some((s) => s.identity === identity) ? (
                    <Status tone="ok">Installed</Status>
                  ) : hit?.paid ? (
                    <span class="meta">Needs a purchase</span>
                  ) : identity ? (
                    <a class="button" href={detail(identity)} aria-label={`Verify release ${identity}`}>
                      Verify release
                    </a>
                  ) : (
                    <span class="meta">Listing only, no release identity</span>
                  ),
              },
            ]}
          />
        </div>
      )}
      {data.nextCursor && (
        <a class="button" href={href(STORE, { cursor: data.nextCursor })}>
          Next packages
        </a>
      )}
    </>
  );
}
