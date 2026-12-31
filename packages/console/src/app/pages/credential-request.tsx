import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, KeyValues, Locked, Resource, Status, Time, useNow } from '../components.js';
import {
  answerFor,
  type CredentialRequestRow,
  credentialRequestTone,
  REQUEST_CREDENTIAL_TYPES,
  type RequestCredentialType,
  readCredentialRequest,
  requestCredentialLabel,
  typedCredentialBody,
  vaultReferenceBody,
} from '../credential-requests.js';
import { holds } from '../format.js';
import { Icon } from '../icons.js';
import { href, segment } from '../router.js';
import '../../styles/api-vault.css';
import { useChange, useConsole, useResource } from '../state.js';

const MANAGE = 'mcp:manage';

/**
 * The page an agent's `api_credential_request` link opens (`/console/api-vault/credential-requests/{id}`,
 * ADR 0048): what the agent asked for and where the credential will be sent, then a form that
 * sends the secret once, straight to the route that seals it (or an AK Vault reference for a
 * collection routed to a device), or Decline. The agent only learns the request's status.
 */
export function CredentialRequestPage({ id }: { id: string }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const request = useResource(manage ? () => client.get('GET /api-credential-requests/{id}', { id }) : null, [
    manage,
    id,
  ]);
  return (
    <>
      <div class="panel-head">
        <nav class="vault-crumbs" aria-label="Breadcrumb">
          <a href={href('/api-vault')}>API Vault</a>
          <span aria-hidden="true">›</span>
        </nav>
        <h1>Credential request</h1>
      </div>
      {manage ? (
        <Resource state={request} now={now} label="the credential request">
          {(data) => {
            const row = readCredentialRequest(data);
            return row ? (
              <RequestAnswer row={row} now={now} onAnswered={request.reload} />
            ) : (
              <p class="notice notice-warn">
                AgentKit sent back something this page does not understand. Reload and try again.
              </p>
            );
          }}
        </Resource>
      ) : (
        <Locked scope={MANAGE} what="credential requests" />
      )}
    </>
  );
}

function RequestAnswer({ row, now, onAnswered }: { row: CredentialRequestRow; now: number; onAnswered: () => void }) {
  const { client } = useConsole();
  const change = useChange<unknown>();
  const pending = row.status === 'pending';
  const details: [string, ComponentChildren][] = [
    [
      'Collection',
      <a key="collection" href={href(`/api-vault/${segment(row.collection.id)}`)}>
        {row.collection.name}
      </a>,
    ],
    ['Environment', <code key="environment">{row.environment.name}</code>],
    ['Sent to', <code key="base">{row.environment.baseUrl}</code>],
    ['Asked by', <code key="client">{row.requestedBy}</code>],
    [
      'Expected',
      row.credentialType
        ? `${requestCredentialLabel(row.credentialType)}${row.header ? ` (${row.header})` : ''}`
        : 'not said',
    ],
    ['Runs on', row.runtime === 'device' ? 'your device (AK Vault)' : 'this gateway (sealed credential)'],
    ['Credential now', row.environment.hasCredential ? 'set' : 'none'],
    [
      'Status',
      <Status key="status" tone={credentialRequestTone(row.status)}>
        {row.status}
      </Status>,
    ],
    ['Expires', <Time key="expires" value={row.expiresAt} now={now} exact />],
  ];
  const send = async (label: string, body: object) => {
    const result = await change.run(label, () =>
      client.post('POST /api-credential-requests/{id}/fulfill', { id: row.id }, answerFor(row, body)),
    );
    if (result?.ok) onAnswered();
  };
  const decline = async () => {
    const result = await change.run('Decline', () =>
      client.post('POST /api-credential-requests/{id}/decline', { id: row.id }, {}),
    );
    if (result?.ok) onAnswered();
  };
  return (
    <div class="vault-column vault-request">
      <span class={`row-icon ${pending ? 'warn' : ''}`} aria-hidden="true">
        <Icon name="key" />
      </span>
      <h2 class="vault-title">A credential for {row.collection.name}</h2>
      {row.reason ? (
        <section aria-labelledby="reason-title">
          <h2 id="reason-title">Your AI app's note</h2>
          <blockquote>{row.reason}</blockquote>
          <p class="meta">Written by your AI app, not by AgentKit: check it matches what you asked for.</p>
        </section>
      ) : null}
      <KeyValues items={details} />
      {pending ? (
        <>
          <div class="notice" role="note">
            Continue only if you asked an agent to work with <strong>{row.collection.name}</strong>.{' '}
            {row.runtime === 'device' ? (
              <>
                Your device reads the secret from AK Vault and sends it only to <code>{row.environment.baseUrl}</code>.
                It never reaches AgentKit or your AI app. The endpoints of this collection wait for your approval again
                afterwards.
              </>
            ) : (
              <>
                The value goes once to AgentKit, which locks it away and sends it only to{' '}
                <code>{row.environment.baseUrl}</code>; your AI app never sees it. Saving it cancels calls still waiting
                for your approval. In Automatic mode the endpoints already on, changes included, use it at once;
                otherwise they wait for your approval again.
              </>
            )}
          </div>
          {row.runtime === 'device' ? (
            <VaultReferenceForm row={row} busy={change.busy !== null} onSubmit={(body) => send('Use AK Vault', body)} />
          ) : (
            <>
              <h2>Type the credential</h2>
              <TypedCredentialForm
                row={row}
                busy={change.busy !== null}
                onSubmit={(body) => send('Seal credential', body)}
              />
            </>
          )}
          <div class="filters">
            <button type="button" disabled={change.busy !== null} onClick={decline}>
              Decline
            </button>
          </div>
        </>
      ) : (
        <p class="meta">
          {row.status === 'fulfilled'
            ? row.fulfillment === 'vault_reference'
              ? 'Answered with an AK Vault reference. The agent can continue.'
              : 'Answered: the credential is sealed. The agent can continue.'
            : row.status === 'declined'
              ? 'Declined. The agent was told.'
              : 'This request expired. The agent can ask again.'}{' '}
          <a href={href(`/api-vault/${segment(row.collection.id)}`)}>Review the collection</a>
        </p>
      )}
      {change.last ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={() => 'Saved.'} />
      ) : null}
    </div>
  );
}

/** What a form suggests: the type and header the agent expected, when it said. */
type ExpectedCredential = Pick<CredentialRequestRow, 'credentialType' | 'header'>;

function initialType(row: ExpectedCredential): RequestCredentialType {
  return row.credentialType ?? 'bearer';
}

function TypeSelect({
  value,
  onChange,
}: {
  value: RequestCredentialType;
  onChange: (type: RequestCredentialType) => void;
}) {
  return (
    <label class="field">
      Type
      <select value={value} onChange={(e: InputEvent) => onChange(e.currentTarget.value as RequestCredentialType)}>
        {REQUEST_CREDENTIAL_TYPES.map((choice) => (
          <option key={choice} value={choice}>
            {requestCredentialLabel(choice)}
          </option>
        ))}
      </select>
    </label>
  );
}

export function TypedCredentialForm({
  row,
  busy,
  onSubmit,
  submit = 'Seal credential',
  label = 'Type the credential',
}: {
  row: ExpectedCredential;
  /** The button's text. */
  submit?: string;
  /** The form's name for a screen reader. */
  label?: string;
  busy: boolean;
  onSubmit: (body: { credential: Record<string, unknown> }) => void;
}) {
  const [type, setType] = useState<RequestCredentialType>(initialType(row));
  const [header, setHeader] = useState(row.header ?? 'X-API-Key');
  const [username, setUsername] = useState('');
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      aria-label={label}
      onSubmit={(event) => {
        event.preventDefault();
        const built = typedCredentialBody(type, value, { header, username });
        if ('problem' in built) {
          setProblem(built.problem);
          return;
        }
        // The value leaves the page once, to the route that seals it.
        setValue('');
        setProblem(null);
        onSubmit(built.body);
      }}
    >
      <div class="filters">
        <TypeSelect value={type} onChange={setType} />
        {type === 'api_key' ? (
          <label class="field">
            Header
            <input value={header} onInput={(e: InputEvent) => setHeader(e.currentTarget.value)} />
          </label>
        ) : null}
        {type === 'basic' ? (
          <label class="field">
            Username
            <input
              autocomplete="off"
              value={username}
              onInput={(e: InputEvent) => setUsername(e.currentTarget.value)}
            />
          </label>
        ) : null}
        <label class="field">
          {type === 'basic' ? 'Password' : 'Value'}
          <input
            type="password"
            autocomplete="off"
            spellcheck={false}
            value={value}
            onInput={(e: InputEvent) => setValue(e.currentTarget.value)}
          />
        </label>
      </div>
      {problem ? (
        <p class="notice notice-warn" role="alert">
          {problem}
        </p>
      ) : null}
      <button type="submit" class="primary" disabled={busy}>
        {busy ? 'Saving…' : submit}
      </button>
    </form>
  );
}

function VaultReferenceForm({
  row,
  busy,
  onSubmit,
}: {
  row: CredentialRequestRow;
  busy: boolean;
  onSubmit: (body: object) => void;
}) {
  const [type, setType] = useState<RequestCredentialType>(initialType(row));
  const [header, setHeader] = useState(row.header ?? '');
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      aria-label="Use an AK Vault secret"
      onSubmit={(event) => {
        event.preventDefault();
        const built = vaultReferenceBody(name, type, header);
        if ('problem' in built) {
          setProblem(built.problem);
          return;
        }
        setProblem(null);
        onSubmit(built.body);
      }}
    >
      <h2>Use an AK Vault secret</h2>
      <p class="meta">
        This collection runs on your device: the device reads the secret from AK Vault (<code>ak secrets</code>) and it
        never reaches this gateway. Name the secret; nothing else is sent.
      </p>
      <div class="filters">
        <label class="field">
          AK Vault secret
          <input
            placeholder="billing/token"
            autocomplete="off"
            spellcheck={false}
            value={name}
            onInput={(e: InputEvent) => setName(e.currentTarget.value)}
          />
        </label>
        <TypeSelect value={type} onChange={setType} />
        {type === 'api_key' ? (
          <label class="field">
            Header (empty for a query parameter)
            <input value={header} onInput={(e: InputEvent) => setHeader(e.currentTarget.value)} />
          </label>
        ) : null}
      </div>
      {problem ? (
        <p class="notice notice-warn" role="alert">
          {problem}
        </p>
      ) : null}
      <button type="submit" class="primary" disabled={busy}>
        {busy ? 'Saving…' : 'Use this secret'}
      </button>
    </form>
  );
}
