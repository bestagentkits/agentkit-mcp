import type { GatewaySourceReadResult, GatewaySourceView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, KeyValues, Panel, Resource, Status, Time } from '../components.js';
import type { Tone } from '../format.js';
import { useChange, useConsole, useResource } from '../state.js';
import { ConfirmDestructive } from './subscription-parts.js';

/** The provider whose quota the gateway may read with a stored key (ADR 0029). */
export const GATEWAY_SOURCE_PROVIDER = 'opencode_go';
/** What the gateway accepts as a key: printable ASCII without spaces, 16 to 512 characters. */
const API_KEY = /^[\x21-\x7e]{16,512}$/;

/** Why a pasted key cannot be sent yet, or null. Only the shape is checked; OpenCode decides. */
export function apiKeyProblem(value: string): string | null {
  if (value.trim() === '') return 'Paste the OpenCode Go API key.';
  return API_KEY.test(value) ? null : 'A key is 16 to 512 printable characters without spaces.';
}

/** What the last provider read means for the person. */
export function readResultMessage(result: string | null): string {
  switch (result) {
    case null:
      return 'No reading yet.';
    case 'ok':
      return 'The last reading was stored.';
    case 'credential_rejected':
      return 'OpenCode rejected the key. Create a new key in the OpenCode console and replace it here.';
    case 'no_subscription':
      return 'The key is valid but no OpenCode Go subscription covers it.';
    case 'redirect_refused':
      return 'OpenCode answered with a redirect, which is never followed; the key was not sent anywhere else.';
    case 'provider_rate_limited':
      return 'OpenCode was limiting requests; try again later.';
    case 'not_linked':
      return 'The source is not linked to an account, so its reading was not stored.';
    case 'conflict':
      return 'The source changed while it was read; ask again.';
    default:
      return 'OpenCode could not be read; the stored figures stay as they are and age to stale.';
  }
}

/**
 * Whether the source's readings reach this account. A source stays listed for the account it was
 * stored for even after its `gw-` binding is unlinked, so the key can still be deleted here.
 */
export function bindingMessage(status: GatewaySourceView['bindingStatus']): string {
  return status === 'linked'
    ? 'Readings are recorded for this account.'
    : 'Its gateway binding is not linked to this account, so readings are not stored. Reconnect it on the Subscriptions page, or delete the stored key.';
}

export function readResultTone(result: string | null): Tone {
  if (result === null) return 'unknown';
  return result === 'ok' ? 'ok' : 'warn';
}

/**
 * The gateway-managed reading of one OpenCode Go account: store a key (sent once, sealed by the
 * gateway and never shown again), ask for a reading, replace the key, or delete it. Shown only on
 * an OpenCode Go account; the instance says whether it allows storing keys at all.
 */
export function GatewaySourcePanel({
  accountId,
  now,
  onChanged,
}: {
  accountId: string;
  now: number;
  onChanged: () => void;
}) {
  const { client } = useConsole();
  const sources = useResource(() => client.get('GET /subscriptions/owner/gateway-sources', {}, { limit: 100 }), []);
  const change = useChange<unknown>();
  const [apiKey, setApiKey] = useState('');
  const problem = apiKeyProblem(apiKey);

  const done = async (label: string, send: () => ReturnType<typeof client.post>) => {
    const result = await change.run(label, send);
    setApiKey('');
    if (result?.ok) {
      sources.reload();
      onChanged();
    }
  };

  return (
    <Panel title="Gateway reading (OpenCode Go)" id="gateway-source">
      <Resource state={sources} now={now} label="the gateway sources">
        {(data) => {
          const source = data.sources.find((item: GatewaySourceView) => item.accountId === accountId) ?? null;
          if (!data.enabled && !source) {
            return (
              <p class="meta">
                This gateway does not store OpenCode Go keys. Report usage from your device with the ak CLI instead.
              </p>
            );
          }
          const keyField = (
            <label class="field field-wide">
              OpenCode Go API key
              <input
                type="password"
                value={apiKey}
                required
                maxLength={512}
                autocomplete="off"
                spellcheck={false}
                onInput={(event: InputEvent) => setApiKey(event.currentTarget.value)}
              />
            </label>
          );
          return (
            <>
              <p class="meta">
                The gateway seals the key with its data keyring, sends it only to OpenCode&apos;s usage endpoint, and
                reads only when you ask. The key is never shown again. OpenCode&apos;s terms allow this only on a
                gateway you run for yourself or with OpenCode&apos;s written approval.
              </p>
              {source ? (
                <>
                  <KeyValues
                    items={[
                      [
                        'State',
                        <Status key="state" tone={source.state === 'active' ? 'ok' : 'warn'}>
                          {source.state === 'active' ? 'active' : 'deleting: delete again to finish'}
                        </Status>,
                      ],
                      [
                        'Reporting',
                        <Status key="binding" tone={source.bindingStatus === 'linked' ? 'ok' : 'warn'}>
                          {bindingMessage(source.bindingStatus)}
                        </Status>,
                      ],
                      ['Last reading', <Time key="read" value={source.lastRefreshAt} now={now} />],
                      [
                        'Last result',
                        <Status key="result" tone={readResultTone(source.lastResult)}>
                          {readResultMessage(source.lastResult)}
                        </Status>,
                      ],
                      ['Key replaced', <Time key="rotated" value={source.rotatedAt} now={now} />],
                    ]}
                  />
                  <div class="actions">
                    {data.enabled && source.state === 'active' ? (
                      <button
                        type="button"
                        disabled={change.busy !== null}
                        onClick={() =>
                          done('Read now', () =>
                            client.post(
                              'POST /subscriptions/owner/gateway-sources/{sourceId}/refresh',
                              { sourceId: source.id },
                              {},
                            ),
                          )
                        }
                      >
                        {change.busy === 'Read now' ? 'Reading…' : 'Read now'}
                      </button>
                    ) : null}
                    <ConfirmDestructive
                      label="Delete stored key"
                      busy={change.busy !== null}
                      consequences={
                        <ul>
                          <li>The stored key is wiped at once, and the readings it took are deleted.</li>
                          <li>
                            OpenCode offers no way for the gateway to revoke the key: revoke it yourself in the OpenCode
                            console.
                          </li>
                        </ul>
                      }
                      onConfirm={() =>
                        done('Delete stored key', () =>
                          client.post(
                            'POST /subscriptions/owner/gateway-sources/{sourceId}/delete',
                            { sourceId: source.id },
                            {},
                          ),
                        )
                      }
                    />
                  </div>
                  {data.enabled && source.state === 'active' ? (
                    <form
                      aria-label="Replace the key"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (problem) return;
                        done('Replace key', () =>
                          client.post(
                            'POST /subscriptions/owner/gateway-sources/{sourceId}/rotate',
                            { sourceId: source.id },
                            { apiKey },
                          ),
                        );
                      }}
                    >
                      <div class="filters">{keyField}</div>
                      <button type="submit" disabled={change.busy !== null || problem !== null}>
                        {change.busy === 'Replace key' ? 'Replacing…' : 'Replace key'}
                      </button>
                    </form>
                  ) : null}
                </>
              ) : (
                <form
                  aria-label="Store an OpenCode Go key"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (problem) return;
                    done('Store key', () =>
                      client.post(
                        'POST /subscriptions/owner/gateway-sources',
                        {},
                        { provider: GATEWAY_SOURCE_PROVIDER, accountId, apiKey },
                      ),
                    );
                  }}
                >
                  <div class="filters">{keyField}</div>
                  {apiKey !== '' && problem ? <p class="meta">{problem}</p> : null}
                  <button type="submit" disabled={change.busy !== null || problem !== null}>
                    {change.busy === 'Store key' ? 'Checking the key…' : 'Store key and read now'}
                  </button>
                </form>
              )}
              {change.last ? (
                <ChangeOutcome
                  label={change.last.label}
                  result={change.last.result}
                  success={(value) =>
                    value && typeof value === 'object' && 'result' in value
                      ? readResultMessage((value as GatewaySourceReadResult).result)
                      : 'The stored key was deleted. Revoke it in the OpenCode console too.'
                  }
                />
              ) : null}
            </>
          );
        }}
      </Resource>
    </Panel>
  );
}
