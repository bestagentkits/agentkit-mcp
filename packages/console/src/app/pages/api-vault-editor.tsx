import { useEffect, useRef, useState } from 'preact/hooks';
import {
  type Definition,
  type Draft,
  importReview,
  object,
  requestFor,
  stringValue,
  title,
} from '../api-vault-draft.js';
import { effectText, readDryRun } from '../api-vault-views.js';
import { ChangeOutcome } from '../components.js';
import { useChange, useConsole } from '../state.js';

function Choice({
  name,
  initial,
  options,
  label,
}: {
  label: string;
  name: string;
  initial: string;
  options: string[];
}) {
  const [value, setValue] = useState(initial);
  return (
    <label class="field">
      {label}
      <select name={name} value={value} onChange={(event) => setValue(event.currentTarget.value)}>
        {options.map((choice) => (
          <option key={choice} value={choice}>
            {choice}
          </option>
        ))}
      </select>
    </label>
  );
}

function Rows({ group, values }: { group: 'variable' | 'param' | 'header' | 'query'; values: unknown }) {
  const parameter = group === 'param';
  const label = { variable: 'Variable', header: 'Header', query: 'Query value', param: 'Parameter' }[group];
  const [rows, setRows] = useState(() => {
    const items: Definition[] =
      parameter && Array.isArray(values)
        ? values.map((item) => object(item) ?? {})
        : Object.entries(object(values) ?? {}).map(([name, value]) => ({ name, value }));
    return items.map((item, key) => ({ item, key }));
  });
  const next = useRef(rows.length);
  return (
    <div>
      {rows.map(({ item, key }, i) => (
        <div class="filters" key={key}>
          <label class="field">
            {label} {i + 1}
            <input required name={parameter ? 'param' : `${group}Key`} defaultValue={stringValue(item.name)} />
          </label>
          {parameter ? (
            <>
              <Choice
                label="In"
                name="location"
                initial={stringValue(item.in) || 'query'}
                options={['query', 'path', 'header']}
              />
              <Choice label="Required" name="required" initial={item.required ? 'yes' : 'no'} options={['no', 'yes']} />
              <label class="field field-wide">
                Schema (JSON)
                <input name="schema" placeholder='{"type":"string"}' defaultValue={JSON.stringify(item.schema)} />
              </label>
              <label class="field field-wide">
                Description
                <input name="paramDescription" defaultValue={stringValue(item.description)} />
              </label>
            </>
          ) : (
            <label class="field field-wide">
              Value
              <input name={`${group}Value`} defaultValue={stringValue(item.value)} />
            </label>
          )}
          <button
            type="button"
            aria-label={`Remove ${label} ${i + 1}`}
            onClick={() => setRows(rows.filter((row) => row.key !== key))}
          >
            Remove
          </button>
        </div>
      ))}
      <button type="button" onClick={() => setRows([...rows, { item: {}, key: next.current++ }])}>
        + Add {label.toLowerCase()}
      </button>
    </div>
  );
}

function EndpointFields({ original }: { original: Definition | undefined }) {
  const body = object(original?.body);
  return (
    <>
      <div class="filters">
        <label class="field">
          Operation name
          <input
            required
            name="name"
            maxLength={64}
            readOnly={!!original}
            defaultValue={stringValue(original?.name)}
            placeholder="get_order"
          />
        </label>
        <Choice
          label="Method"
          name="method"
          initial={stringValue(original?.method) || 'GET'}
          options={['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']}
        />
        <label class="field field-wide">
          Path
          <input required name="path" defaultValue={stringValue(original?.path)} placeholder="/orders/{id}" />
        </label>
        <Choice
          label="Risk"
          name="risk"
          initial={stringValue(original?.risk) || 'unknown'}
          options={['unknown', 'read', 'write', 'destructive']}
        />
      </div>
      <label class="field">
        Title
        <input name="title" maxLength={200} defaultValue={stringValue(original?.title)} />
      </label>
      <label class="field">
        Description
        <textarea name="description" maxLength={4000} defaultValue={stringValue(original?.description)} />
      </label>
      <h3>Request parameters</h3>
      <p class="meta">
        Add a path parameter for each placeholder. Set authentication under Environments → Set credential. Keep secrets
        out of the definition.
      </p>
      <Rows group="param" values={original?.parameters} />
      <Rows group="query" values={original?.query} />
      <Rows group="header" values={original?.headers} />
      <label class="field">
        Body schema (JSON, leave blank for no body)
        <textarea
          name="body"
          rows={4}
          placeholder='{"type":"object","properties":{"note":{"type":"string"}}}'
          defaultValue={body ? JSON.stringify(body.schema, null, 2) : ''}
        />
      </label>
      <label class="field field-check">
        <input type="checkbox" name="bodyRequired" defaultChecked={body?.required === true} />
        Require a body
      </label>
    </>
  );
}

function Fields({ draft }: { draft: Draft }) {
  if (draft.kind === 'toggle') return <p>Change whether agents can use this collection.</p>;
  if (draft.kind === 'remove' || ('remove' in draft && draft.remove))
    return <p>Review the effects before removing this item.</p>;
  if (draft.kind === 'operation') return <EndpointFields original={draft.original} />;
  const original = draft.kind === 'environment' ? draft.original : undefined;
  return (
    <>
      {draft.kind === 'create' || (draft.kind === 'import' && !draft.id) ? (
        <label class="field">
          Collection name
          <input name="name" maxLength={32} required placeholder="orders" />
        </label>
      ) : null}
      {draft.kind === 'import' ? (
        <>
          <p class="meta">
            Paste OpenAPI, Postman, cURL or an AgentKit export. Remove secrets first. Conflicts keep the existing
            definitions.
          </p>
          <label class="field">
            Import document
            <textarea name="document" required rows={10} spellcheck={false} />
          </label>
        </>
      ) : (
        <>
          <div class="filters">
            <label class="field">
              Environment name
              <input
                required
                maxLength={32}
                name={draft.kind === 'create' ? 'environment' : 'name'}
                readOnly={!!original}
                defaultValue={stringValue(original?.name) || (draft.kind === 'create' ? 'default' : '')}
              />
            </label>
            <label class="field field-wide">
              Base URL
              <input
                type="url"
                name="baseUrl"
                required
                placeholder="https://api.example.com/v1"
                defaultValue={stringValue(original?.baseUrl)}
              />
            </label>
          </div>
          {draft.kind === 'environment' ? (
            <div class="filters">
              <Choice
                label="Calls"
                name="invoke"
                initial={stringValue(original?.invoke) || 'inherit'}
                options={['inherit', 'approve', 'deny']}
              />
              {original?.active ? (
                <span>Active environment</span>
              ) : (
                <label class="field field-check">
                  <input name="active" type="checkbox" />
                  Make active
                </label>
              )}
            </div>
          ) : null}
          <p class="meta">
            Variables are public to managers. Set authentication separately under Environments → Set credential.
          </p>
          <Rows group="variable" values={original?.variables} />
        </>
      )}
    </>
  );
}

export function VaultEditor({
  draft,
  close,
  saved,
}: {
  draft: Draft;
  close: () => void;
  saved: (data: unknown) => void;
}) {
  const { client } = useConsole();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const change = useChange();
  const [problem, setProblem] = useState('');
  const [preview, setPreview] = useState<{
    send: ReturnType<typeof requestFor>;
    effects: string[];
    summary?: string;
  } | null>(null);
  const label = title(draft);
  const busy = change.busy !== null;
  const test = async (data: FormData) => {
    setProblem('');
    change.clear();
    let review = null;
    if (draft.kind === 'import') {
      const body = { format: 'auto', document: stringValue(data.get('document')).trim() };
      const result = await change.run('Preview import', () =>
        draft.id
          ? client.post('POST /connections/{id}/import/preview', { id: draft.id }, body)
          : client.post('POST /connections/rest-import/preview', {}, body),
      );
      if (!result?.ok) return;
      review = importReview(result.data);
      if (!review) return setProblem('The gateway did not return an import preview.');
    }
    let send: ReturnType<typeof requestFor>;
    try {
      send = requestFor(client, draft, data, review?.digest);
    } catch (error) {
      return setProblem(error instanceof Error ? error.message : 'Invalid fields.');
    }
    const result = await change.run('Test definition', () => send(true));
    if (!result?.ok) return;
    const plan = readDryRun(result.data);
    if (!plan) return setProblem('Missing test results. Reload the collection before trying again.');
    setPreview({ send, effects: plan.effects, ...(review ? { summary: review.summary } : {}) });
  };
  const confirm = async () => {
    if (!preview) return;
    const result = await change.run(label, () => preview.send(false));
    if (result?.ok) saved(result.data);
    else setPreview(null);
  };
  return (
    <dialog
      ref={dialog}
      class="vault-editor"
      aria-labelledby="vault-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <h2 id="vault-heading">{label}</h2>
      <form
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (!preview && !busy) void test(new FormData(event.currentTarget));
        }}
      >
        <fieldset disabled={busy || !!preview}>
          <Fields draft={draft} />
        </fieldset>
        {problem ? <p role="alert">{problem}</p> : null}
        {change.last && !change.last.result.ok ? (
          <ChangeOutcome label={change.last.label} result={change.last.result} success={() => null} />
        ) : null}
        {preview ? (
          <section class="notice" role="status">
            <strong>Test passed. Nothing saved yet.</strong>
            {preview.summary ? <pre>{preview.summary}</pre> : null}
            <ul>
              {preview.effects.map((effect) => (
                <li key={effect}>{effectText(effect)}</li>
              ))}
            </ul>
          </section>
        ) : (
          <p class="meta">Test validates the definition without calling the API or saving changes.</p>
        )}
        <div class="filters">
          {preview ? (
            <>
              <button type="button" class="primary" disabled={busy} onClick={confirm}>
                {busy
                  ? 'Saving…'
                  : draft.kind === 'remove' || ('remove' in draft && draft.remove)
                    ? 'Confirm deletion'
                    : 'Confirm and save'}
              </button>
              <button type="button" disabled={busy} onClick={() => setPreview(null)}>
                Back to edit
              </button>
            </>
          ) : (
            <button class="primary" type="submit" disabled={busy}>
              {busy ? 'Testing…' : 'Test and preview'}
            </button>
          )}
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  );
}
