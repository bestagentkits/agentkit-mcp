import type { SkillCatalog, SkillInstallationView } from '@agentkit-mcp/core/console-api';
import { KeyValues, Panel, Status } from '../components.js';
import { href, navigate } from '../router.js';
import { STORE } from './skill-library.js';

export function CatalogCards({
  listing,
  data,
  q,
  filter,
  cursor,
  skills,
}: {
  listing: string | null;
  data: SkillCatalog;
  q: string;
  filter: string;
  cursor: string;
  skills: SkillInstallationView[];
}) {
  const detail = (identity: string) => href(STORE, { identity, q, filter, cursor });
  if (listing) {
    const hit = data.listings.find((item) => item.slug === listing);
    return (
      <Panel title={hit?.name || listing} actions={<a href={href(STORE, { q, filter, cursor })}>Back to results</a>}>
        {!hit ? (
          <p class="notice">This listing is no longer in the results. Search again to refresh it.</p>
        ) : (
          <>
            <Status tone="unknown">Unverified listing</Status>
            <p>{hit.description}</p>
            <KeyValues
              items={[
                ['Author', hit.author || 'Unknown'],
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
  const listings = data.listings.filter((hit) => !filter || (filter === 'paid' ? hit.paid : !hit.paid));
  return (
    <>
      {data.browseUnavailable && (
        <p class="notice">
          The package index is unavailable. Showing code review listings instead. You can still check an exact package
          name.
        </p>
      )}
      {data.listings.length > 0 && (
        <div class="panel-head">
          <h2>{q ? `Results for “${q}”` : 'Code review picks'}</h2>
          <label>
            Access
            <select value={filter} onChange={(e) => navigate(href(STORE, { q, filter: e.currentTarget.value }))}>
              <option value="">All listings</option>
              <option value="public">Free</option>
              <option value="paid">Paid</option>
            </select>
          </label>
        </div>
      )}
      {!listings.length && !data.packages.length && (
        <p class="notice">No matches. Try another keyword or clear the filters.</p>
      )}
      <div class="market-grid">
        {data.packages.map((identity) => (
          <article class="market-card" key={identity}>
            <div class="market-meta">
              <Status tone="unknown">Public package</Status>
              {skills.some((s) => s.identity === identity) && <Status tone="ok">Installed</Status>}
            </div>
            <h2>{identity}</h2>
            <a href={detail(identity)}>Verify release</a>
          </article>
        ))}
        {listings.map((hit) => (
          <article class="market-card" key={hit.slug}>
            <div class="market-meta">
              <Status tone="unknown">Unverified listing</Status>
              {hit.paid ? <Status tone="warn">Paid</Status> : hit.category}
            </div>
            <h3>
              <a href={href(STORE, { q, filter, cursor, listing: hit.slug })}>{hit.name || hit.slug}</a>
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
