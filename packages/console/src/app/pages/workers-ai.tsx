import type { DecisionProviderView } from '@agentkit-mcp/core/console-api';
import { useRef, useState } from 'preact/hooks';
import { ChangeOutcome, Panel, RefreshButton, Resource, useNow } from '../components.js';
import { useChange, useConsole, useResource } from '../state.js';
import { ConfirmButton } from './swarm-parts.js';

const example = '@cf/meta/llama-3.1-8b-instruct';
const limit = 3;

/** Keep keys in place. The gateway will reject a stale revision or a new account without a token. */
export function workersAiUpdate(
  view: DecisionProviderView,
  index: number,
  accountId: string,
  model: string,
  token: string,
) {
  const current = view.providers[index];
  if (
    (!view.configured && view.revision !== 0) ||
    (current ? current.provider !== 'workers_ai' : index !== view.providers.length || index >= limit)
  )
    return null;
  if (!token && (!current || current.accountId !== accountId)) return null;
  const providers = view.providers.map(({ provider, model, accountId, baseUrl }) => ({
    provider,
    model,
    ...(accountId && { accountId }),
    ...(baseUrl && { baseUrl }),
  }));
  providers.splice(index, 1, { provider: 'workers_ai', model, accountId, ...(token && { key: token }) });
  const { revision, maxCallsPerDay, maxCandidates, timeoutMs, rerankByDefault } = view;
  return {
    providers,
    providerVersion: view.providerVersion,
    revision,
    maxCallsPerDay,
    maxCandidates,
    timeoutMs,
    rerankByDefault,
  };
}

function Editor({
  view,
  index,
  busy,
  save,
  remove,
}: {
  view: DecisionProviderView;
  index: number;
  busy: boolean;
  save: (body: NonNullable<ReturnType<typeof workersAiUpdate>>) => void;
  remove: () => void;
}) {
  const current = view.providers[index];
  const [account, setAccount] = useState(current?.accountId ?? '');
  const [model, setModel] = useState(current?.model ?? example);
  const field = useRef<HTMLInputElement>(null);
  const needsToken = !current || current.accountId !== account;
  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!field.current || busy) return;
          const body = workersAiUpdate(view, index, account, model, field.current.value);
          field.current.value = '';
          if (body) save(body);
        }}
      >
        <fieldset disabled={busy}>
          <legend>{index === 0 ? 'Primary provider' : 'Fallback ' + index} · Workers AI</legend>
          <label class="field field-wide">
            Cloudflare account ID
            <input
              type="text"
              required
              pattern="[a-f0-9]{32}"
              title="32 hexadecimal characters"
              maxLength={32}
              value={account}
              spellcheck={false}
              onInput={(e) => setAccount(e.currentTarget.value.trim().toLowerCase())}
            />
          </label>
          <label class="field field-wide">
            Chat model ID
            <input
              type="text"
              required
              maxLength={128}
              value={model}
              placeholder={example}
              spellcheck={false}
              onInput={(e) => setModel(e.currentTarget.value.trim())}
            />
          </label>
          <label class="field field-wide">
            Cloudflare API token {needsToken ? '(required)' : '(leave blank to keep the saved token)'}
            <input
              type="password"
              required={needsToken}
              ref={field}
              minLength={8}
              maxLength={512}
              autoComplete="off"
              spellcheck={false}
            />
          </label>
          <p class="meta">
            Use a token with Workers AI Read for this account only. Never enter a deployment token or Global API Key.
            Tokens are encrypted and cannot be viewed here.
          </p>
          {view.rerankByDefault ? (
            <label class="check">
              <input type="checkbox" required /> I understand that reranking is already on by default and Cloudflare may
              charge for future routes.
            </label>
          ) : null}
          <div class="actions">
            <button type="submit" class="primary">
              {current ? 'Save changes' : 'Add Workers AI'}
            </button>
          </div>
        </fieldset>
      </form>
      {current ? (
        <div class="actions">
          <ConfirmButton
            busy={busy}
            label="Remove Workers AI"
            keepLabel="Keep provider"
            onConfirm={remove}
            consequences={
              view.providers.length > 1
                ? 'Remove this provider and its saved token. The remaining providers keep their order.'
                : 'Delete the saved token and return to deterministic routing.'
            }
          />
        </div>
      ) : null}
    </>
  );
}

export function WorkersAIPage() {
  const { client } = useConsole();
  const now = useNow();
  const settings = useResource(() => client.get('GET /decisions/provider'), []);
  const change = useChange<string>();
  const busy = change.busy !== null || settings.loading || !settings.result?.ok;
  const update = async (
    index: number,
    view: DecisionProviderView,
    body?: NonNullable<ReturnType<typeof workersAiUpdate>>,
  ) => {
    const result = await change.run(body ? 'Save Workers AI' : 'Remove Workers AI', async () => {
      const response = body
        ? await client.put('PUT /decisions/provider', {}, body)
        : await client.del(
            'DELETE /decisions/provider',
            {},
            { workersAiIndex: index, revision: view.revision, providerVersion: view.providerVersion },
          );
      if (!response.ok) return response;
      return {
        ...response,
        data: body ? 'Workers AI settings saved. No inference request was sent.' : 'Workers AI provider removed.',
      };
    });
    if (result?.ok) settings.reload();
  };
  return (
    <>
      <div class="panel-head">
        <h1>Cloudflare Workers AI</h1>
        <RefreshButton busy={settings.loading || change.busy !== null} onClick={settings.reload} />
      </div>
      <p>
        Use your Cloudflare account to rank tools for a task. When reranking runs, the provider receives task text and
        candidate details. Cloudflare bills your account for model calls. Saving settings makes no model call.
      </p>
      <Panel title="Decision Layer">
        {change.last ? (
          <ChangeOutcome label={change.last.label} result={change.last.result} success={(message) => message} />
        ) : null}
        <Resource state={settings} now={now} label="reranking providers">
          {(view) => {
            if (!view.configured && view.revision !== 0)
              return (
                <p role="alert">The current settings could not be read. Contact your operator before changing them.</p>
              );
            const indices = view.providers.flatMap((provider, index) =>
              provider.provider === 'workers_ai' ? [index] : [],
            );
            if (!indices.length && view.providers.length < limit) indices.push(view.providers.length);
            return (
              <>
                <p>
                  {view.rerankByDefault ? 'Reranking is on by default.' : 'Reranking runs only when requested.'}{' '}
                  {view.usedToday} of {view.maxCallsPerDay} calls used today (UTC).
                </p>
                {view.providers.length ? (
                  <ol>
                    {view.providers.map((provider, index) => (
                      <li key={index}>
                        {provider.provider === 'workers_ai' ? 'Workers AI' : provider.provider} ·{' '}
                        <code>{provider.model}</code>
                      </li>
                    ))}
                  </ol>
                ) : null}
                {view.lastFailure ? (
                  <p class="notice notice-warn">Last reranking failure: {view.lastFailure.reason}</p>
                ) : null}
                {indices.length ? (
                  indices.map((index) => (
                    <Editor
                      key={`${view.providerVersion}-${index}`}
                      index={index}
                      view={view}
                      busy={busy}
                      save={(body) => void update(index, view, body)}
                      remove={() => void update(index, view)}
                    />
                  ))
                ) : (
                  <p>
                    All three provider slots are in use. Free a slot through the management API before adding Workers
                    AI.
                  </p>
                )}
              </>
            );
          }}
        </Resource>
      </Panel>
      <Panel title="Hosted Swarm">
        <p>
          The gateway operator deploys and manages the hosted Swarm runtime. To choose a model for agents, open Swarm
          and select Model providers.
        </p>
      </Panel>
    </>
  );
}
