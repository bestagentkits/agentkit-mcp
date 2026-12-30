import { useEffect, useRef } from 'preact/hooks';
import { ChangeOutcome, Resource } from '../components.js';
import { Icon } from '../icons.js';
import { failureOf, useChange, useConsole, useResource } from '../state.js';
import { Ago, ConfirmButton } from './swarm-parts.js';

export function CloudflarePanel({ now }: { now: number }) {
  const { client } = useConsole();
  const state = useResource(() => client.get('GET /swarm/cloudflare'), []);
  const change = useChange<string>();
  const form = useRef<HTMLFormElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const failure = failureOf(change.last?.result);
  const runtimes = failure?.details?.runtimes;
  const busy = change.busy !== null || state.loading;
  useEffect(() => {
    if (runtimes) picker.current?.focus();
  }, [runtimes]);
  function setSecrets(fields: Record<string, string> = {}) {
    for (const el of form.current?.querySelectorAll<HTMLInputElement>('input[type=password]') ?? [])
      el.value = fields[el.name] ?? '';
  }
  async function update(action: 'save' | 'test' | 'remove', fields: Record<string, string> = {}) {
    if (action === 'save' || runtimes) setSecrets();
    const result = await change.run('Cloudflare', async () => {
      const answer = await client.post('POST /swarm/cloudflare', {}, { action, ...fields });
      if (!answer.ok) return answer;
      return {
        ...answer,
        data:
          action === 'remove'
            ? 'Disconnected. Cloudflare resources were left in place.'
            : answer.data.active
              ? 'Verified. New sessions use your Cloudflare runtime.'
              : 'Verified the Durable Objects and sandbox Container. New sessions use the gateway runtime.',
      };
    });
    if (!result) return;
    if (result.ok) {
      form.current?.reset();
      state.reload();
    } else if (result.details?.runtimes) {
      // Only an unfinished choice gets its masked inputs back. Keep secrets out of component state.
      setSecrets(fields);
    }
  }
  return (
    <section class="swarm-block" aria-label="Cloudflare infrastructure">
      <p class="swarm-lead">
        Run agents on your own Cloudflare account instead of the gateway’s. Connect an existing Swarm deployment:
        Cloudflare runs agents in Durable Objects and provides a Container for each sandbox.
      </p>
      <Resource state={{ ...state, last: undefined }} now={now} label="Cloudflare configuration">
        {(data) => (
          <>
            <div class="swarm-runtime">
              <div class="swarm-runtime-head">
                <div>
                  <strong>
                    {data.active ? 'New sessions use your Cloudflare runtime' : 'New sessions use the gateway runtime'}
                  </strong>
                  {data.connected ? (
                    <p class="meta">
                      Account ending in {data.accountSuffix}, last verified{' '}
                      {data.checkedAt && <Ago value={data.checkedAt} now={now} />}
                    </p>
                  ) : null}
                </div>
                {data.connected ? (
                  <div class="actions">
                    <button type="button" disabled={busy} onClick={() => update('test')}>
                      Test connection
                    </button>
                    <ConfirmButton
                      label="Disconnect Cloudflare"
                      keepLabel="Stay connected"
                      busy={busy}
                      consequences="New sessions use the gateway. Finish sessions and delete retained content first, or wait for expiry. This does not remove resources in Cloudflare."
                      onConfirm={() => void update('remove')}
                    />
                  </div>
                ) : null}
              </div>
              {data.connected ? (
                <ul class="swarm-resources">
                  <li>
                    <Icon name="server" />
                    <div class="swarm-resource">
                      <span>Durable Objects</span>
                      <code>{data.runtime}</code>
                    </div>
                  </li>
                  <li>
                    <Icon name="overview" />
                    <div class="swarm-resource">
                      <span>Container</span>
                      <code>{data.sandbox}</code>
                    </div>
                  </li>
                </ul>
              ) : null}
            </div>
            <div class="swarm-block-head">
              <h2>{data.connected ? 'Use another deployment' : 'Connect a deployment'}</h2>
              <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">
                Create a token
              </a>
            </div>
            <form
              ref={form}
              class="swarm-connect"
              onSubmit={(event) => {
                event.preventDefault();
                if (busy) return;
                const input = new FormData(event.currentTarget);
                const runtime = String(input.get('runtime') ?? '');
                const runtimeKey = String(input.get('runtimeKey') ?? '').trim();
                void update('save', {
                  accountId: String(input.get('accountId')).trim(),
                  apiToken: String(input.get('apiToken')).trim(),
                  ...(runtime && { runtime }),
                  ...(runtimeKey && { runtimeKey }),
                });
              }}
            >
              <div class="swarm-pair">
                <label class="field">
                  Cloudflare Account ID
                  <input
                    name="accountId"
                    disabled={busy}
                    onInput={() => {
                      if (!runtimes) return;
                      setSecrets();
                      change.clear();
                    }}
                    autoComplete="off"
                    spellcheck={false}
                    required
                    pattern="[a-fA-F0-9]{32}"
                    maxLength={32}
                  />
                </label>
                <label class="field">
                  Cloudflare API Token
                  <input
                    name="apiToken"
                    type="password"
                    autoComplete="off"
                    required
                    minLength={8}
                    maxLength={2048}
                    disabled={busy}
                  />
                </label>
              </div>
              <p class="meta">
                Use a token with read access to Workers and Containers in this account. Secrets are encrypted and never
                shown again.
              </p>
              <details class="swarm-more">
                <summary>Run sessions on my infrastructure</summary>
                <p>
                  Use a dedicated Swarm runtime on workers.dev with its own model and sandbox. Connecting sends new
                  tasks, files and directions to that deployment. Gateway model keys stay here. Repository work needs
                  GitHub delivery configured for the same GitHub App.
                </p>
                <label class="field">
                  Runtime signing key
                  <input
                    type="password"
                    name="runtimeKey"
                    minLength={32}
                    maxLength={512}
                    autoComplete="off"
                    disabled={busy}
                  />
                </label>
                <p class="meta">Use that runtime’s SWARM_RUNTIME_KEY. Leave blank for resource checks only.</p>
              </details>
              {runtimes && (
                <>
                  <p id="runtime-help" role="status">
                    {failure.message}
                  </p>
                  <label class="field">
                    Swarm runtime
                    <select name="runtime" ref={picker} required aria-describedby="runtime-help">
                      <option value="">Choose a Worker</option>
                      {runtimes.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              <div class="actions">
                <button type="submit" disabled={busy} class="primary">
                  {data.connected ? 'Verify and replace' : 'Verify and connect'}
                </button>
                {runtimes && (
                  <button
                    type="button"
                    onClick={() => {
                      form.current?.reset();
                      change.clear();
                    }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          </>
        )}
      </Resource>
      {change.last && !runtimes && (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={(text) => text} />
      )}
    </section>
  );
}
