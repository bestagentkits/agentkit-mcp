import { useState } from 'preact/hooks';
import type { ImportReview } from '../api-vault-draft.js';
import { Status } from '../components.js';

const sources = { url: 'OpenAPI URL', file: 'Upload file', paste: 'Paste text' } as const;
type Source = keyof typeof sources;

export function ImportFields() {
  const [source, setSource] = useState<Source>('url');
  return (
    <>
      <fieldset class="vault-sources" aria-label="Import source">
        {(Object.keys(sources) as Source[]).map((key) => (
          <button type="button" key={key} aria-pressed={source === key} onClick={() => setSource(key)}>
            {sources[key]}
          </button>
        ))}
      </fieldset>
      {source === 'url' ? (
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
            Use a direct HTTPS link to OpenAPI 3 JSON or YAML. The gateway checks the document again before saving.
            Redirects and signed links are unsupported.
          </p>
        </>
      ) : (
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
      )}
      <details>
        <summary>Environment settings</summary>
        <p class="meta">
          Provide a base URL for a missing or relative server. You can rename a single imported environment here.
        </p>
        <div class="filters">
          <label class="field">
            Environment name
            <input name="environment" maxLength={32} placeholder="staging" />
          </label>
          <label class="field field-wide">
            Fallback base URL
            <input type="url" name="baseUrl" placeholder="https://api.example.com/v1" />
          </label>
        </div>
      </details>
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
      <div class="panel-head">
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

export function ImportChoices({ review }: { review: ImportReview }) {
  return (
    <>
      <p class="meta" role="status">
        Found {review.summary}. {review.auth ? `The API requests ${review.auth} authentication. ` : ''}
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
