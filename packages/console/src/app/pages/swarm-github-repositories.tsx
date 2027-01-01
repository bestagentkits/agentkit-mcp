import { useEffect, useRef, useState } from 'preact/hooks';
import type { SwarmGitHubRepositories } from '../api.js';
import { useConsole } from '../state.js';

type Repository = SwarmGitHubRepositories['repositories'][number];
/** Read on by itself this far; a gateway with very many installations then asks. */
const PAGES_AT_ONCE = 8;

interface List {
  found: Repository[];
  next: string | null;
  busy: boolean;
  failed: string | null;
  connectAgain: boolean;
}
const START: List = { found: [], next: null, busy: true, failed: null, connectAgain: false };

interface Props {
  busy: boolean;
  /** Signs in at GitHub again, which tells the gateway which organizations there are now. */
  onConnectAgain: () => void;
}

/** One name once, in the order a person looks for it. */
export function mergeRepositories(found: readonly Repository[], more: readonly Repository[]): Repository[] {
  const byId = new Map([...found, ...more].map((repository) => [repository.repositoryId, repository]));
  return [...byId.values()].sort((a, b) =>
    a.repository.localeCompare(b.repository, 'en', { sensitivity: 'base', numeric: true }),
  );
}

/** The repositories agents can work on now: the App is installed and the connected account can push. */
export function GitHubRepositoryList({ busy: leaving, onConnectAgain }: Props) {
  const { client } = useConsole();
  const [list, setList] = useState(START);
  const [filter, setFilter] = useState('');
  // A later read replaces an earlier one that is still under way.
  const latest = useRef(0);

  const read = async (from: string | null, before: Repository[]) => {
    latest.current += 1;
    const mine = latest.current;
    let found = before;
    let next = from;
    setList((now) => ({ ...now, found, next, busy: true, failed: null }));
    for (let page = 0; page < PAGES_AT_ONCE; page += 1) {
      const answer = await client.get('GET /swarm/github/repositories', {}, { cursor: next });
      if (latest.current !== mine) return;
      if (!answer.ok) return setList((now) => ({ ...now, found, next, busy: false, failed: answer.message }));
      found = mergeRepositories(found, answer.data.repositories);
      next = answer.data.next;
      const connectAgain = answer.data.connectAgain === true;
      setList({ found, next, busy: next !== null && page + 1 < PAGES_AT_ONCE, failed: null, connectAgain });
      if (next === null) return;
    }
  };
  useEffect(() => {
    void read(null, []);
    return () => {
      latest.current += 1;
    };
  }, []);

  const { found, next, busy, failed, connectAgain } = list;
  const wanted = filter.trim().toLowerCase();
  const shown = wanted ? found.filter(({ repository }) => repository.toLowerCase().includes(wanted)) : found;
  return (
    <div class="swarm-repositories">
      <div class="swarm-repositories-head">
        <h2>Repositories{found.length > 0 ? ` (${found.length}${next === null ? '' : '+'})` : ''}</h2>
        <button type="button" disabled={busy} onClick={() => read(null, [])}>
          Refresh
        </button>
      </div>
      {found.length > 10 || filter ? (
        <input
          type="search"
          aria-label="Filter repositories"
          placeholder="Filter by name"
          value={filter}
          onInput={(event) => setFilter(event.currentTarget.value)}
        />
      ) : null}
      {found.length > 0 ? (
        <ul>
          {shown.map(({ repositoryId, repository, private: hidden, ready }) => (
            <li key={repositoryId}>
              <a href={`https://github.com/${repository}`} target="_blank" rel="noopener noreferrer">
                {repository}
              </a>
              <span class="meta">
                {hidden ? 'Private' : 'Public'}
                {ready ? '' : ' · Accept the App’s new permissions on GitHub first'}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {wanted && found.length > 0 && shown.length === 0 ? <p>No repository matches that name.</p> : null}
      <p role="status">
        {busy
          ? 'Reading your repositories from GitHub…'
          : failed
            ? `The list could not be read: ${failed}`
            : found.length > 0
              ? ''
              : next === null
                ? 'No repository yet. Install the GitHub App and select the repositories your agents may work on, then press Refresh. For an organization, press Update from GitHub.'
                : 'None found yet. Look for more.'}
      </p>
      {!busy && next !== null ? (
        <button type="button" onClick={() => read(next, found)}>
          {failed ? 'Try again' : 'Look for more'}
        </button>
      ) : null}
      {!busy ? (
        <p class="meta">
          {connectAgain
            ? 'Repositories of your organizations can be missing. '
            : 'Installed the App on another organization? '}
          <button type="button" disabled={leaving} onClick={onConnectAgain}>
            Update from GitHub
          </button>
        </p>
      ) : null}
    </div>
  );
}
