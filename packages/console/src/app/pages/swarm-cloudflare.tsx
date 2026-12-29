import { useRef } from 'preact/hooks';
import { ChangeOutcome, Panel, Resource } from '../components.js';
import { useChange, useConsole, useResource } from '../state.js';
import { Ago, ConfirmButton } from './swarm-parts.js';

export function CloudflarePanel({ now }: { now: number }) {
  const { client } = useConsole();
  const state = useResource(() => client.get('GET /swarm/cloudflare'), []);
  const change = useChange<string>();
  const form = useRef<HTMLFormElement>(null);
  const busy = change.busy !== null || state.loading;
  async function update(action: 'save' | 'test' | 'remove', fields = {}) {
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
    if (result?.ok) {
      form.current?.reset();
      state.reload();
    }
  }
  return (
    <Panel title="Cloudflare infrastructure">
      <p>
        Connect an existing Swarm deployment. Cloudflare runs agents in Durable Objects and provides a Container for
        each sandbox.
      </p>
      <Resource state={{ ...state, last: undefined }} now={now} label="Cloudflare configuration">
        {(data) => (
          <>
            {data.connected ? (
              <div class="swarm-card">
                <strong>Account ending in {data.accountSuffix}</strong>
                <p>Durable Objects · {data.runtime}</p>
                <p>Container · {data.sandbox}</p>
                <p class="meta">Last verified {data.checkedAt && <Ago value={data.checkedAt} now={now} />}</p>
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
              </div>
            ) : null}
            <p>
              <strong>New sessions</strong> · {data.active ? 'Your Cloudflare runtime' : 'Gateway runtime'}
            </p>
            <form
              ref={form}
              onSubmit={(event) => {
                event.preventDefault();
                if (busy) return;
                const input = new FormData(event.currentTarget);
                const runtimeKey = String(input.get('runtimeKey') ?? '').trim();
                for (const el of event.currentTarget.querySelectorAll<HTMLInputElement>('input[type=password]'))
                  el.value = '';
                void update('save', {
                  accountId: String(input.get('accountId')).trim(),
                  apiToken: String(input.get('apiToken')).trim(),
                  ...(runtimeKey && { runtimeKey }),
                });
              }}
            >
              <div class="grid">
                <label class="field">
                  Cloudflare Account ID
                  <input
                    name="accountId"
                    autoComplete="off"
                    spellcheck={false}
                    required
                    pattern="[a-fA-F0-9]{32}"
                    maxLength={32}
                  />
                </label>
                <label class="field">
                  Cloudflare API Token
                  <input name="apiToken" type="password" autoComplete="off" required minLength={8} maxLength={2048} />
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
                  <input type="password" name="runtimeKey" minLength={32} maxLength={512} autoComplete="off" />
                </label>
                <p class="meta">Use that runtime’s SWARM_RUNTIME_KEY. Leave blank for resource checks only.</p>
              </details>
              <div class="actions">
                <button type="submit" disabled={busy} class="primary">
                  {data.connected ? 'Verify and replace' : 'Verify and connect'}
                </button>
                <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">
                  Create a token
                </a>
              </div>
            </form>
          </>
        )}
      </Resource>
      {change.last && <ChangeOutcome label={change.last.label} result={change.last.result} success={(text) => text} />}
    </Panel>
  );
}
