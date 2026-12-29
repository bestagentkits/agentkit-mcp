import { useEffect, useRef, useState } from 'preact/hooks';
import type { SwarmProvidersView } from '../api.js';
import { ChangeOutcome, Panel, Resource } from '../components.js';
import { useChange, useConsole, useResource } from '../state.js';
import { ConfirmButton } from './swarm-parts.js';

type Provider = SwarmProvidersView['selected'];
const names = {
  deepseek: 'DeepSeek',
  'opencode-go': 'OpenCode Go',
  'openai-codex': 'ChatGPT',
  default: 'Gateway default',
};

type Change = (
  provider: Provider,
  action: 'save' | 'test' | 'remove' | 'select' | 'connect' | 'poll' | 'cancel',
  apiKey?: string,
) => Promise<void>;

function KeyForm({
  provider,
  settings,
  busy,
  change,
}: {
  provider: 'deepseek' | 'opencode-go';
  settings: SwarmProvidersView;
  busy: boolean;
  change: Change;
}) {
  const field = useRef<HTMLInputElement>(null);
  const label = names[provider];
  const saved = provider === 'deepseek' ? settings.deepseek : settings.openCodeGo;
  const selected = provider === settings.selected;
  return (
    <li>
      <strong>{label}</strong> · {saved ? 'Key saved' : 'No key saved'}
      {provider === 'opencode-go' ? (
        <p class="meta">
          Use your own OPENCODE_API_KEY. Runs count against your OpenCode Go allowance. A key saved for reading
          subscription usage is separate.
        </p>
      ) : null}
      <form
        method="post"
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
            name={provider === 'opencode-go' ? 'OPENCODE_API_KEY' : 'DEEPSEEK_API_KEY'}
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

function ChatGPTForm({
  settings,
  device,
  busy,
  change,
}: {
  settings: SwarmProvidersView;
  device: SwarmProvidersView['device'];
  busy: boolean;
  change: Change;
}) {
  const selected = settings.selected === 'openai-codex';
  return (
    <li>
      <strong>ChatGPT</strong> · {settings.chatgpt ? 'Connected' : 'Not connected'}
      <p class="meta">Sign in with OpenAI to use GPT-6 Luna in Pi. Runs use your ChatGPT allowance.</p>
      {device ? (
        <>
          <p role="status">
            Enter{' '}
            <strong>
              <code>{device.userCode}</code>
            </strong>{' '}
            on{' '}
            <a href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer">
              OpenAI’s device login page
            </a>{' '}
            before {new Date(device.expiresAt).toLocaleTimeString()}. Keep this tab open. Never share this code.
          </p>
          <p class="meta">Waiting for approval. If needed, enable device code login in ChatGPT security settings.</p>
          <button type="button" disabled={busy} onClick={() => change('openai-codex', 'cancel')}>
            Cancel sign-in
          </button>
        </>
      ) : (
        <div class="actions">
          <button type="button" class="primary" disabled={busy} onClick={() => change('openai-codex', 'connect')}>
            {settings.chatgpt ? 'Reconnect ChatGPT' : 'Sign in with ChatGPT'}
          </button>
          {settings.chatgpt && !selected ? (
            <button type="button" disabled={busy} onClick={() => change('openai-codex', 'select')}>
              Use ChatGPT
            </button>
          ) : null}
          {settings.chatgpt ? (
            <ConfirmButton
              label="Disconnect ChatGPT"
              keepLabel="Keep connected"
              busy={busy}
              consequences={`Runs using this connection can no longer make model calls. ${selected ? 'New runs use the gateway default. ' : ''}This deletes the saved tokens from Swarm.`}
              onConfirm={() => void change('openai-codex', 'remove')}
            />
          ) : null}
        </div>
      )}
    </li>
  );
}

export function ProvidersPanel({ now, onChanged }: { now: number; onChanged: () => void }) {
  const { client } = useConsole();
  const settings = useResource(() => client.get('GET /swarm/providers'), []);
  const result = useChange<string>();
  const [device, setDevice] = useState<SwarmProvidersView['device']>();
  const busy = result.busy !== null || settings.loading;
  const locked = busy || !!device;
  const change: Change = async (provider, action, apiKey) => {
    const label = names[provider];
    const answer = await result.run(label, async () => {
      const response = await client.post(
        'POST /swarm/providers',
        {},
        {
          provider,
          action,
          ...(apiKey && { apiKey }),
          ...(device && (action === 'poll' || action === 'cancel') && { loginId: device.loginId }),
        },
      );
      if (!response.ok) return response;
      setDevice(response.data.device);
      if (response.data.device) return { ...response, data: '' };
      const data =
        action === 'cancel'
          ? 'ChatGPT sign-in cancelled.'
          : action === 'remove' && provider === 'openai-codex'
            ? 'ChatGPT disconnected.'
            : action === 'test'
              ? `${label} key verified.`
              : action === 'remove'
                ? `${label} key removed.`
                : `New runs will use ${label}.`;
      return { ...response, data };
    });
    if (answer && !answer.ok && action === 'poll') setDevice(undefined);
    if (answer?.ok && answer.data && action !== 'test' && action !== 'cancel') {
      settings.reload();
      onChanged();
    }
  };
  useEffect(() => {
    if (!device || busy) return;
    const timer = window.setTimeout(() => void change('openai-codex', 'poll'), device.intervalMs);
    return () => window.clearTimeout(timer);
  }, [device, busy]);
  return (
    <Panel title="Model providers" id="swarm-providers">
      <Resource state={settings} now={now} label="model providers">
        {(settings) => (
          <>
            <p>
              New runs use <strong>{names[settings.selected]}</strong>
              {settings.selected === 'default'
                ? ` (${settings.openCodeAllowed ? 'OpenCode Go' : 'DeepSeek'}, if configured)`
                : settings.selected === 'openai-codex'
                  ? ' with your connected account'
                  : ' with your saved key'}
              .
            </p>
            <p class="meta">
              Keys and sign-in tokens are encrypted and never shown again. Connecting selects the provider for new runs,
              including automated runs. Replacing credentials stops further calls with the old ones.
            </p>
            {settings.selected !== 'default' ? (
              <button type="button" disabled={locked} onClick={() => change('default', 'select')}>
                Use gateway default
              </button>
            ) : null}
            <ul class="swarm-list">
              <KeyForm provider="deepseek" settings={settings} busy={locked} change={change} />
              <KeyForm provider="opencode-go" settings={settings} busy={locked} change={change} />
              <ChatGPTForm settings={settings} device={device} busy={busy} change={change} />
            </ul>
          </>
        )}
      </Resource>
      {result.last && (!result.last.result.ok || result.last.result.data) ? (
        <ChangeOutcome label={result.last.label} result={result.last.result} success={(said) => said} />
      ) : null}
    </Panel>
  );
}
