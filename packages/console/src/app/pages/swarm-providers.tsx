import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SwarmProvidersView } from '../api.js';
import { ChangeOutcome, Resource, Status } from '../components.js';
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

/** One provider: which one new runs use, its state, its actions and what it needs. */
function ProviderRow({
  name,
  selected,
  state,
  about,
  actions,
  children,
}: {
  name: string;
  selected: boolean;
  state?: ComponentChildren;
  about: ComponentChildren;
  actions?: ComponentChildren;
  children?: ComponentChildren;
}) {
  return (
    <li class="swarm-provider" data-selected={selected}>
      <span class="swarm-radio" aria-hidden="true" />
      <div class="swarm-provider-main">
        <p class="swarm-provider-name">
          <strong>{name}</strong> {state}
          {selected ? <span class="visually-hidden"> (in use)</span> : null}
        </p>
        <p class="meta">{about}</p>
      </div>
      {actions ? <div class="actions">{actions}</div> : null}
      {children ? <div class="swarm-provider-body">{children}</div> : null}
    </li>
  );
}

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
  const form = (
    <form
      method="post"
      class="swarm-key"
      onSubmit={(event) => {
        event.preventDefault();
        if (!field.current || busy) return;
        const apiKey = field.current.value;
        field.current.value = '';
        void change(provider, 'save', apiKey);
      }}
    >
      <label class="field">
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
      <button type="submit" disabled={busy}>
        Verify and use {label}
      </button>
    </form>
  );
  return (
    <ProviderRow
      name={label}
      selected={selected}
      state={<Status tone={saved ? 'ok' : 'unknown'}>{saved ? 'Key saved' : 'No key saved'}</Status>}
      about={
        provider === 'opencode-go'
          ? 'Use your own OPENCODE_API_KEY. Runs count against your OpenCode Go allowance. A key saved for reading subscription usage is separate.'
          : 'DeepSeek bills your key.'
      }
      actions={
        saved ? (
          <>
            {selected ? null : (
              <button type="button" disabled={busy} onClick={() => change(provider, 'select')}>
                Use saved {label} key
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              aria-label={`Test saved ${label} key`}
              onClick={() => change(provider, 'test')}
            >
              Test key
            </button>
          </>
        ) : null
      }
    >
      {saved ? (
        <details class="swarm-more">
          <summary aria-label={`Replace or remove ${label} key`}>Replace or remove</summary>
          {form}
          <ConfirmButton
            label={`Remove ${label} key`}
            keepLabel="Keep key"
            busy={busy}
            consequences={`Runs using this key can no longer make model calls. ${selected ? 'New runs use the gateway default. ' : ''}Revoke the key separately at ${label}.`}
            onConfirm={() => void change(provider, 'remove')}
          />
        </details>
      ) : (
        form
      )}
    </ProviderRow>
  );
}

function DeviceCode({
  device,
  busy,
  change,
}: {
  device: NonNullable<SwarmProvidersView['device']>;
  busy: boolean;
  change: Change;
}) {
  const [copied, setCopied] = useState('');
  return (
    <div class="swarm-device">
      <p>Enter this code on OpenAI’s device login page before {new Date(device.expiresAt).toLocaleTimeString()}.</p>
      <p class="swarm-device-code">
        <code>{device.userCode}</code>
      </p>
      <div class="actions">
        <a class="button-primary" href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer">
          Open OpenAI’s device login page
        </a>
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(device.userCode);
              setCopied('Copied.');
            } catch {
              setCopied('Select the code and copy it.');
            }
          }}
        >
          Copy code
        </button>
        <button type="button" disabled={busy} onClick={() => change('openai-codex', 'cancel')}>
          Cancel sign-in
        </button>
      </div>
      <p class="meta" role="status">
        {copied} Waiting for your approval. Keep this tab open, and never share the code. If needed, enable device code
        login in ChatGPT security settings.
      </p>
    </div>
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
    <ProviderRow
      name="ChatGPT"
      selected={selected}
      state={
        <Status tone={settings.chatgpt ? 'ok' : 'unknown'}>
          {device ? 'Signing in' : settings.chatgpt ? 'Connected' : 'Not connected'}
        </Status>
      }
      about="GPT-6 Luna in Pi. Runs use your ChatGPT allowance."
      actions={
        device ? null : (
          <>
            <button type="button" disabled={busy} onClick={() => change('openai-codex', 'connect')}>
              {settings.chatgpt ? 'Reconnect ChatGPT' : 'Sign in with ChatGPT'}
            </button>
            {settings.chatgpt && !selected ? (
              <button type="button" disabled={busy} onClick={() => change('openai-codex', 'select')}>
                Use ChatGPT
              </button>
            ) : null}
          </>
        )
      }
    >
      {device ? (
        <DeviceCode device={device} busy={busy} change={change} />
      ) : settings.chatgpt ? (
        <ConfirmButton
          label="Disconnect ChatGPT"
          keepLabel="Keep connected"
          busy={busy}
          consequences={`Runs using this connection can no longer make model calls. ${selected ? 'New runs use the gateway default. ' : ''}This deletes the saved tokens from Swarm.`}
          onConfirm={() => void change('openai-codex', 'remove')}
        />
      ) : null}
    </ProviderRow>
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
    <section class="swarm-block" aria-label="Model providers">
      <Resource state={settings} now={now} label="model providers">
        {(settings) => (
          <>
            <p class="swarm-lead">
              New runs use <strong>{names[settings.selected]}</strong>
              {settings.selected === 'default'
                ? ` (${settings.openCodeAllowed ? 'OpenCode Go' : 'DeepSeek'}, if configured)`
                : settings.selected === 'openai-codex'
                  ? ' with your connected account'
                  : ' with your saved key'}
              .
            </p>
            <ul class="swarm-providers">
              <KeyForm provider="deepseek" settings={settings} busy={locked} change={change} />
              <ChatGPTForm settings={settings} device={device} busy={busy} change={change} />
              <KeyForm provider="opencode-go" settings={settings} busy={locked} change={change} />
              <ProviderRow
                name="Gateway default"
                selected={settings.selected === 'default'}
                about="Whatever this gateway is set up with."
                actions={
                  settings.selected !== 'default' ? (
                    <button
                      type="button"
                      disabled={locked}
                      aria-label="Use gateway default"
                      onClick={() => change('default', 'select')}
                    >
                      Use this
                    </button>
                  ) : null
                }
              />
            </ul>
            <p class="meta">
              Keys and sign-in tokens are encrypted and never shown again. Connecting selects the provider for new runs,
              including automated runs. Replacing credentials stops further calls with the old ones.
            </p>
          </>
        )}
      </Resource>
      {result.last && (!result.last.result.ok || result.last.result.data) ? (
        <ChangeOutcome label={result.last.label} result={result.last.result} success={(said) => said} />
      ) : null}
    </section>
  );
}
