import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { ImportReview } from '../api-vault-draft.js';
import { Status } from '../components.js';
import { NameInput } from './api-vault-name.js';

const sources = { url: 'OpenAPI URL', file: 'Upload file', paste: 'Paste text' } as const;
type Source = keyof typeof sources;
/** Where a new API comes from: a document, or only its address. */
export type ApiSource = Source | 'base';
const apiSources = { ...sources, base: 'Base URL only' } as const;

function SourcePicker<Key extends string>({
  options,
  chosen,
  choose,
}: {
  options: Record<Key, string>;
  chosen: Key;
  choose: (key: Key) => void;
}) {
  return (
    <fieldset class="vault-sources" aria-label="Import source">
      {(Object.keys(options) as Key[]).map((key) => (
        <button type="button" key={key} aria-pressed={chosen === key} onClick={() => choose(key)}>
          {options[key]}
        </button>
      ))}
    </fieldset>
  );
}

function SourceInput({ source }: { source: Source }) {
  if (source === 'url') {
    return (
      <>
        <label class="field">
          Public OpenAPI URL
          <input
            type="url"
            name="openapiUrl"
            pattern="https://.+"
            required
            maxLength={2048}
            placeholder="https://api.example.com/openapi.json"
            spellcheck={false}
          />
        </label>
        <p class="meta">
          A direct HTTPS link to an OpenAPI 3 file, JSON or YAML. Redirects and signed links are not followed.
        </p>
      </>
    );
  }
  return (
    <>
      {source === 'file' ? (
        <label class="field">
          Document file
          <input type="file" name="file" required accept=".json,.yaml,.yml,.txt,.curl,.env" />
        </label>
      ) : (
        <label class="field">
          Import document
          <textarea name="document" required rows={8} spellcheck={false} />
        </label>
      )}
      <p class="meta">
        OpenAPI, Postman, cURL, dotenv or an AgentKit export, up to 2 MiB. Remove secrets before importing.
      </p>
    </>
  );
}

function FallbackBaseUrl() {
  return (
    <label class="field field-wide">
      Fallback base URL
      <input type="url" name="baseUrl" placeholder="https://api.example.com/v1" />
    </label>
  );
}

/** Adding a document's operations to a collection that exists. */
export function ImportFields() {
  const [source, setSource] = useState<Source>('url');
  return (
    <>
      <SourcePicker options={sources} chosen={source} choose={setSource} />
      <SourceInput source={source} />
      <details>
        <summary>Environment settings</summary>
        <p class="meta">
          Provide a base URL for a missing or relative server. You can rename a single imported environment here.
        </p>
        <div class="filters">
          <NameInput label="Environment name" name="environment" placeholder="staging" />
          <FallbackBaseUrl />
        </div>
      </details>
    </>
  );
}

/** A new API: its document or base URL, and the key if it has one. Everything else has a default. */
export function NewApiFields({
  source,
  choose,
  nameFor,
  children,
}: {
  source: ApiSource;
  choose: (source: ApiSource) => void;
  nameFor: (baseUrl: string) => string;
  children: ComponentChildren;
}) {
  const [baseUrl, setBaseUrl] = useState('');
  const base = source === 'base';
  return (
    <>
      <SourcePicker options={apiSources} chosen={source} choose={choose} />
      <input type="hidden" name="from" value={source} />
      {base ? (
        <>
          <label class="field">
            Base URL
            <input
              type="url"
              name="baseUrl"
              required
              value={baseUrl}
              placeholder="https://api.example.com/v1"
              onInput={(event) => setBaseUrl(event.currentTarget.value)}
            />
          </label>
          <NameInput label="Name (optional)" name="name" placeholder={nameFor(baseUrl) || 'From the address'} />
        </>
      ) : (
        <SourceInput source={source} />
      )}
      <label class="field">
        API key (optional)
        <input type="password" name="apiKey" autocomplete="off" maxLength={4000} spellcheck={false} />
      </label>
      <p class="meta">Sealed on the gateway and never shown again. You can also add it later.</p>
      <details>
        <summary>Advanced: environment, where the key goes{base ? ', variables' : ''}</summary>
        <div class="filters">
          <NameInput label="Environment name" name="environment" placeholder="default" />
          {!base && <FallbackBaseUrl />}
          <label class="field">
            Send the key in this header
            <input name="keyHeader" maxLength={64} placeholder="Authorization (Bearer)" spellcheck={false} />
          </label>
          {base && (
            <label class="field">
              Or in this query parameter
              <input name="credentialQuery" maxLength={64} placeholder="api_key" spellcheck={false} />
            </label>
          )}
        </div>
        {base && (
          <>
            <p class="meta">
              A key in the address can appear in the service’s logs; a header is safer. Variables are shown to managers
              and used in an endpoint as <code>{'{{region}}'}</code>.
            </p>
            {children}
          </>
        )}
      </details>
    </>
  );
}

/** The name a read document suggests, and what its sign-in still needs. */
export function NewApiReview({ review, name, keyed }: { review: ImportReview; name: string; keyed: boolean }) {
  return (
    <>
      <NameInput label="Name" name="name" required defaultValue={name} />
      {keyed && review.auth === 'basic' && (
        <label class="field">
          Username that goes with the key
          <input name="apiUser" required autocomplete="off" spellcheck={false} />
        </label>
      )}
      {keyed && !review.auth && (
        <p class="meta">The document names no sign-in method, so the key is sent as a Bearer token.</p>
      )}
      {!keyed && review.auth && (
        <p class="meta">This API needs a key. Add it on the collection page after saving, or go back and add it now.</p>
      )}
    </>
  );
}

function Choices({ group, rows }: { group: 'operations' | 'environments'; rows: ImportReview['operations'] }) {
  const [selected, setSelected] = useState(
    () => new Set(rows.filter((item) => !item.conflict).map((item) => item.name)),
  );
  if (!rows.length) return null;
  return (
    <section>
      <div class="panel-head vault-head">
        <h3>
          {group === 'operations' ? 'Operations' : 'Environments'} · {selected.size} of {rows.length}
        </h3>
        <button
          type="button"
          class="ghost"
          onClick={() => setSelected(new Set(rows.filter((item) => !item.conflict).map((item) => item.name)))}
        >
          {rows.some((item) => item.conflict) ? 'Select non-conflicting' : 'Select all'}
        </button>
        <button type="button" class="ghost" onClick={() => setSelected(new Set())}>
          Clear
        </button>
      </div>
      <div class="vault-choices">
        {rows.map((item) => (
          <label key={item.name}>
            <input
              name={group}
              type="checkbox"
              checked={selected.has(item.name)}
              value={item.name}
              onChange={(event) => {
                const next = new Set(selected);
                if (event.currentTarget.checked) next.add(item.name);
                else next.delete(item.name);
                setSelected(next);
              }}
            />
            <span>
              <strong>{item.name}</strong>
              <code>{item.detail}</code>
            </span>
            {item.conflict ? (
              <Status tone="warn">{selected.has(item.name) ? 'Replace existing' : 'Keep existing'}</Status>
            ) : null}
          </label>
        ))}
      </div>
    </section>
  );
}

const signIn: Record<string, string> = {
  bearer: 'a Bearer token',
  api_key: 'an API key',
  basic: 'a username and password',
};

export function ImportChoices({ review }: { review: ImportReview }) {
  return (
    <>
      <p class="meta" role="status">
        Found {review.summary}. {review.auth ? `The API signs in with ${signIn[review.auth] ?? 'a key'}. ` : ''}
        Choose what to import. Selecting a conflicting definition replaces the stored one.
      </p>
      <Choices group="environments" rows={review.environments} />
      <Choices group="operations" rows={review.operations} />
      {review.omissions.length ? (
        <details class="notice notice-warn">
          <summary>Skipped or adjusted items ({review.omissions.length})</summary>
          <ul>
            {review.omissions.map((message, index) => (
              <li key={`${index}-${message}`}>{message}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}
