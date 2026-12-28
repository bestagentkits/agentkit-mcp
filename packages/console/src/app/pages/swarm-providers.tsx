import { useRef } from 'preact/hooks';
import type { SwarmProvidersView } from '../api.js';
import { ChangeOutcome, Panel, Resource } from '../components.js';
import { useChange, useConsole, useResource } from '../state.js';
import { ConfirmButton } from './swarm-parts.js';

type Provider = SwarmProvidersView['selected'];
const names = { deepseek: 'DeepSeek', 'opencode-go': 'OpenCode Go', default: 'Gateway default' };

type Change = (provider: Provider, action: 'save' | 'test' | 'remove' | 'select', apiKey?: string) => Promise<void>;

function KeyForm({
  provider,
  settings,
  busy,
  change,
}: {
  provider: Exclude<Provider, 'default'>;
  settings: SwarmProvidersView;
  busy: boolean;
  change: Change;
}) {
  const field = useRef<HTMLInputElement>(null);
  const label = names[provider];
  const saved = provider === 'deepseek' ? settings.deepseek : settings.openCodeGo;
  const allowed = provider === 'deepseek' || settings.openCodeAllowed;
  const selected = provider === settings.selected;
  return (
    <li>
      <strong>{label}</strong> · {saved ? 'Key saved' : allowed ? 'No key saved' : 'Restricted'}
      {!allowed ? (
        <p class="meta">Only the OpenCode Go subscriber designated by this gateway can use their key here.</p>
      ) : (
        <>
          {provider === 'opencode-go' ? (
            <p class="meta">
              Use only on a gateway you run for yourself or with written permission from OpenCode. A key for reading
              subscription usage is separate.
            </p>
          ) : null}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!field.current || busy) return;
              const apiKey = field.current.value;
              field.current.value = '';
              void change(provider, 'save', apiKey);
            }}
          >
            <label class="field field-wide">
              {saved ? 'Replace ' : ''}
              {label} API key
              <input
                type="password"
                required
                minLength={8}
                maxLength={2048}
                autoComplete="off"
                spellcheck={false}
                ref={field}
                disabled={busy}
              />
            </label>
            <div class="actions">
              <button type="submit" class="primary" disabled={busy}>
                Verify and use {label}
              </button>
              {saved ? (
                <button type="button" disabled={busy} onClick={() => change(provider, 'test')}>
                  Test saved {label} key
                </button>
              ) : null}
              {saved && !selected ? (
                <button type="button" disabled={busy} onClick={() => change(provider, 'select')}>
                  Use saved {label} key
                </button>
              ) : null}
            </div>
          </form>
        </>
      )}
      {saved ? (
        <div class="actions">
          <ConfirmButton
            label={`Remove ${label} key`}
            keepLabel="Keep key"
            busy={busy}
            consequences={`Runs using this key can no longer make model calls. ${selected ? 'New runs use the gateway default. ' : ''}Revoke the key separately at ${label}.`}
            onConfirm={() => void change(provider, 'remove')}
          />
        </div>
      ) : null}
    </li>
  );
}

export function ProvidersPanel({ now, onChanged }: { now: number; onChanged: () => void }) {
  const { client } = useConsole();
  const settings = useResource(() => client.get('GET /swarm/providers'), []);
  const result = useChange<string>();
  const busy = result.busy !== null || settings.loading;
  const change: Change = async (provider, action, apiKey) => {
    const label = names[provider];
    const answer = await result.run(label, async () => {
      const response = await client.post('POST /swarm/providers', {}, { provider, action, ...(apiKey && { apiKey }) });
      if (!response.ok) return response;
      const data =
        action === 'test'
          ? `${label} key verified.`
          : action === 'remove'
            ? `${label} key removed.`
            : `New runs will use ${label}.`;
      return { ...response, data };
    });
    if (answer?.ok && action !== 'test') {
      settings.reload();
      onChanged();
    }
  };
  return (
    <Panel title="Model providers" id="swarm-providers">
      <Resource state={settings} now={now} label="model providers">
        {(settings) => (
          <>
            <p>
              New runs use <strong>{names[settings.selected]}</strong>
              {settings.selected === 'default'
                ? ` (${settings.openCodeAllowed ? 'OpenCode Go' : 'DeepSeek'}, if configured)`
                : ' with your saved key'}
              .
            </p>
            <details>
              <summary>Manage API keys for DeepSeek and OpenCode Go</summary>
              <p class="meta">
                Your key is encrypted and never shown again. Verification checks access without generating text. Agents
                can spend your provider balance on new runs, including automated runs. Replacing a key stops further
                calls with the old key.
              </p>
              {settings.selected !== 'default' ? (
                <button type="button" disabled={busy} onClick={() => change('default', 'select')}>
                  Use gateway default
                </button>
              ) : null}
              <ul class="swarm-list">
                <KeyForm provider="deepseek" settings={settings} busy={busy} change={change} />
                <KeyForm provider="opencode-go" settings={settings} busy={busy} change={change} />
              </ul>
            </details>
          </>
        )}
      </Resource>
      {result.last ? (
        <ChangeOutcome label={result.last.label} result={result.last.result} success={(said) => said} />
      ) : null}
    </Panel>
  );
}
