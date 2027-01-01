import { useEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome, Resource } from '../components.js';
import { GITHUB_INTERRUPTED_PATH, GITHUB_PATH } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { GitHubRepositoryList } from './swarm-github-repositories.js';
import { GitHubAppSetup } from './swarm-github-setup.js';
import { Ago, ConfirmButton } from './swarm-parts.js';

const FIXES = 'When the checks of such a draft fail, your agents may push up to two further commits to it.';
const REVIEWS =
  'A reviewer with push access can request changes on the current draft. The agent may send that review to the model and push fixes within the same two attempts and spending limit while the run is active.';
/** For a connection made while the page did not say that yet. */
const NOT_YET = `Connect again to allow one more thing. ${FIXES} Until then they do that only in a run you approve after reading so, or for a trigger rule saved with it.`;

/**
 * Connect, see and disconnect the GitHub account coding runs use. `back` is what GitHub added to the
 * address: its code and state are used once and leave the address at once; anything else, like an
 * installation id, is ignored.
 */
interface GitHubProps {
  back: URLSearchParams | undefined;
  now: number;
}

export function GitHubPanel({ enabled, ...props }: GitHubProps & { enabled: boolean }) {
  if (enabled) return <GitHubConnection {...props} />;
  return <DisabledGitHub back={props.back} />;
}

// The disabled deployment has no GitHub routes. Do not send even a status request or replay a callback.
function DisabledGitHub({ back }: Pick<GitHubProps, 'back'>) {
  const place = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!back) return;
    window.history.replaceState(null, '', GITHUB_PATH);
    place.current?.focus();
  }, []);
  return (
    <section ref={place} tabIndex={-1} class="swarm-block swarm-github" aria-label="GitHub App">
      <GitHubAppSetup enabled={false} setup />
    </section>
  );
}

function GitHubConnection({ back, now }: GitHubProps) {
  const { client } = useConsole();
  const github = useResource(() => client.get('GET /swarm/github'), []);
  const change = useChange<string>();
  const [returned] = useState(back);
  const [interrupted] = useState(() => window.location.pathname === GITHUB_INTERRUPTED_PATH);
  const [leaving, setLeaving] = useState(false);
  const place = useRef<HTMLElement>(null);
  const busy = change.busy !== null || leaving;

  const finish = (code: string, state: string) =>
    change.run('Connect GitHub', async () => {
      const answer = await client.post('POST /swarm/github/complete', {}, { code, state });
      if (answer.ok) return { ...answer, data: 'GitHub is connected. Tell your agent to go ahead.' };
      if (answer.kind !== 'offline') return answer;
      // Without an answer nobody knows whether the account was connected. The page asks which one is
      // now and names it, because it may be the one from before.
      const current = await client.get('GET /swarm/github');
      if (!current.ok) return current;
      const login = current.data.account?.login;
      if (!login) return answer;
      const data = `GitHub is connected as ${login}. If that is not the account you chose, try again.`;
      return { ...current, data };
    });

  // What GitHub sent is used once, on arrival.
  useEffect(() => {
    if (!returned) return;
    window.history.replaceState(null, '', GITHUB_PATH);
    place.current?.focus();
    const [code, state] = [returned.get('code'), returned.get('state')];
    if (code && state) void finish(code, state).then(github.reload);
  }, []);

  /** `keep` signs in again without changing what the account already allows. */
  const connect = async (keep = false) => {
    let url = '';
    await change.run('Connect GitHub', async () => {
      // Every page that offers this button says what the fixes are, while the gateway makes them.
      const fixes = github.result?.ok && github.result.data.fixesChecks;
      const reviews = github.result?.ok && github.result.data.reviewFeedback;
      const held = keep && github.last?.data.account;
      const answer = await client.post(
        'POST /swarm/github/connect',
        {},
        held
          ? {
              updatesDraft: held.updatesDraft === true,
              ...(reviews && held.reviewFeedback && { reviewFeedback: true }),
            }
          : fixes
            ? { updatesDraft: true, ...(reviews && { reviewFeedback: true }) }
            : {},
      );
      if (!answer.ok) return answer;
      url = answer.data.url;
      return { ...answer, data: 'Opening GitHub…' };
    });
    if (!url.startsWith('https://')) return;
    setLeaving(true);
    window.location.assign(url);
  };
  const disconnect = async () => {
    await change.run('Disconnect GitHub', async () => {
      const answer = await client.post('POST /swarm/github/disconnect');
      return answer.ok ? { ...answer, data: 'GitHub is disconnected.' } : answer;
    });
    github.reload();
  };

  return (
    <section ref={place} tabIndex={-1} class="swarm-block swarm-github" aria-label="GitHub App">
      <p class="swarm-lead">
        Agents fix code in repositories you can push to. One draft pull request for each issue, never merged.
      </p>
      {change.last ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={(said) => said} />
      ) : interrupted ? (
        <p role="status">
          Connecting GitHub was not finished, because you had to sign in here first. Please try again.
        </p>
      ) : returned?.has('error') ? (
        <p role="status">GitHub was not connected. You can try again whenever you like.</p>
      ) : null}
      <Resource state={github} now={now} label="your GitHub connection">
        {({ available, account, fixesChecks, reviewFeedback }) => {
          if (account) {
            return (
              <div class="swarm-account">
                <span class="swarm-avatar" aria-hidden="true">
                  {account.login.charAt(0).toUpperCase()}
                </span>
                <div class="swarm-account-text">
                  <p>
                    Connected as <strong>{account.login}</strong>, <Ago value={account.connectedAt} now={now} />. Your
                    agents can only work on repositories this account can push to, and open draft pull requests there
                    without asking you again: one for each issue you name, up to ten in one request.
                    {fixesChecks && account.updatesDraft ? ` ${FIXES}` : ''}
                    {reviewFeedback && account.reviewFeedback ? ` ${REVIEWS}` : ''}
                  </p>
                  {fixesChecks && !account.updatesDraft ? <p>{NOT_YET}</p> : null}
                  {reviewFeedback && !account.reviewFeedback ? (
                    <p>Connect again to allow review fixes. {REVIEWS}</p>
                  ) : null}
                  <p class="meta">Switching to another account also stops the runs that work with this one.</p>
                  <div class="actions">
                    {(fixesChecks && !account.updatesDraft) || (reviewFeedback && !account.reviewFeedback) ? (
                      <button type="button" class="primary" disabled={busy || !available} onClick={() => connect()}>
                        Connect again and allow fixes
                      </button>
                    ) : null}
                    <button type="button" disabled={busy || !available} onClick={() => connect()}>
                      Use another account
                    </button>
                    <ConfirmButton
                      label="Disconnect GitHub"
                      keepLabel="Keep it connected"
                      busy={busy}
                      consequences="Runs that work on your repositories stop and cannot continue, and no new one can start until you connect again. Draft pull requests that are already open stay on GitHub."
                      onConfirm={disconnect}
                    />
                  </div>
                </div>
              </div>
            );
          }
          if (!available) return <p>This gateway is not set up for GitHub yet. Research runs work without it.</p>;
          return (
            <>
              {github.result?.ok && github.result.data.installUrl ? (
                <p>
                  <a class="button" href={github.result.data.installUrl} target="_blank" rel="noopener noreferrer">
                    Install GitHub App
                  </a>
                </p>
              ) : null}
              <p>
                Connect GitHub once, and your agents can fix code for you. They can only work on repositories you can
                push to.
              </p>
              <p>
                By connecting, you allow them to open draft pull requests in those repositories without asking you
                again: one for each issue you name, so one request may open up to ten. Everyone who can read a
                repository sees its drafts.{fixesChecks ? ` ${FIXES}` : ''}
                {reviewFeedback ? ` ${REVIEWS}` : ''} Nothing is merged, and you can disconnect at any time.
              </p>
              <button type="button" class="primary" disabled={busy} onClick={() => connect()}>
                Connect GitHub
              </button>
            </>
          );
        }}
      </Resource>
      {github.last?.data.account && github.last.data.available ? (
        // Another account has other repositories, so the list starts again with it.
        <GitHubRepositoryList
          key={`${github.last.data.account.login}:${github.last.data.account.connectedAt}`}
          busy={busy}
          onConnectAgain={() => connect(true)}
        />
      ) : null}
      <GitHubAppSetup
        enabled
        installUrl={github.last?.data.account ? github.last.data.installUrl : undefined}
        setup={github.last?.data.available === false || returned?.has('setup') === true}
      />
    </section>
  );
}
