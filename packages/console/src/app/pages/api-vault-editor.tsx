import { useEffect, useRef, useState } from 'preact/hooks';
import {
  addCredential,
  type Definition,
  type Draft,
  fromSpec,
  type ImportReview,
  importReview,
  importSelection,
  importSource,
  object,
  requestFor,
  stringValue,
  title,
} from '../api-vault-draft.js';
import { effectText, readDryRun, readEnvironments } from '../api-vault-views.js';
import { ChangeOutcome } from '../components.js';
import { nameFromUrl, uniqueName } from '../connection-name.js';
import { Modal } from '../dismiss.js';
import { useChange, useConsole } from '../state.js';
import { type ApiSource, ImportChoices, ImportFields, NewApiFields, NewApiReview } from './api-vault-import.js';
import { NameInput, slugName } from './api-vault-name.js';
import { useExistingConnections } from './connection-new.js';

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
            <input
              required
              name={parameter ? 'param' : `${group}Key`}
              defaultValue={stringValue(item.name)}
              placeholder={group === 'variable' ? 'region' : undefined}
            />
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
        Add a path parameter for each placeholder. Set authentication under Credentials &amp; secrets. Keep secrets out
        of the definition.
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

function Fields({
  draft,
  source,
  choose,
  nameFor,
}: {
  draft: Draft;
  source: ApiSource;
  choose: (source: ApiSource) => void;
  nameFor: (baseUrl: string) => string;
}) {
  if (draft.kind === 'create') {
    return (
      <NewApiFields source={source} choose={choose} nameFor={nameFor}>
        <Rows group="variable" values={undefined} />
      </NewApiFields>
    );
  }
  if (draft.kind === 'import') return <ImportFields />;
  if (draft.kind === 'toggle') return <p>Change whether agents can use this collection.</p>;
  if (draft.kind === 'remove' || ('remove' in draft && draft.remove))
    return <p>Review the effects before removing this item.</p>;
  if (draft.kind === 'operation') return <EndpointFields original={draft.original} />;
  if (draft.kind === 'activate')
    return (
      <p>
        Calls will use <code>{stringValue(draft.original.baseUrl)}</code> by default. Review the affected operations
        before switching.
      </p>
    );
  const original = draft.kind === 'environment' || draft.kind === 'duplicate' ? draft.original : undefined;
  const copy = draft.kind === 'duplicate';
  const invoke = copy ? 'inherit' : stringValue(original?.invoke) || 'inherit';
  return (
    <>
      {copy ? (
        <p class="meta">
          Copies the base URL, variables and key placement. The new environment inherits the collection policy and can
          use the collection credential on the same host.
        </p>
      ) : null}
      <div class="filters">
        <NameInput
          label="Environment name"
          required
          name="name"
          readOnly={!!original && !copy}
          placeholder="staging"
          defaultValue={copy ? '' : stringValue(original?.name)}
        />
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
      {draft.kind === 'environment' || copy ? (
        <div class="filters">
          <Choice
            label="Calls"
            name="invoke"
            initial={invoke}
            options={invoke === 'allow' ? ['allow', 'inherit', 'approve', 'deny'] : ['inherit', 'approve', 'deny']}
          />
          {original?.active && !copy ? (
            <span>Active environment</span>
          ) : (
            <label class="field field-check">
              <input name="active" type="checkbox" />
              Make active
            </label>
          )}
        </div>
      ) : null}
      <label class="field">
        API key query parameter (optional)
        <input
          name="credentialQuery"
          maxLength={64}
          defaultValue={stringValue(original?.credentialQuery)}
          placeholder="Leave blank to send credentials in headers"
        />
      </label>
      <p class="meta">
        Enter only the parameter name. A key in the address can appear in the service’s logs. Use a header when
        possible.
      </p>
      <h3>Variables</h3>
      <p class="meta">
        Managers can see these values. Reference a variable with <code>{'{{region}}'}</code> in an endpoint. Add keys
        and passwords under Credentials &amp; secrets.
      </p>
      <Rows group="variable" values={original?.variables} />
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
  const form = useRef<HTMLFormElement>(null);
  const change = useChange();
  const [problem, setProblem] = useState('');
  const [reading, setReading] = useState(false);
  const [review, setReview] = useState<{ source: FormData; view: ImportReview } | null>(null);
  const [preview, setPreview] = useState<{
    send: ReturnType<typeof requestFor>;
    effects: string[];
    summary?: string;
    /** Seals the typed key on the collection just imported. */
    seal?: ((saved: unknown) => Promise<boolean>) | undefined;
  } | null>(null);
  const [source, setSource] = useState<ApiSource>('url');
  const [keyUnsaved, setKeyUnsaved] = useState<unknown>(null);
  const names = useExistingConnections();
  const taken = new Set(names.result?.ok ? names.result.data.items.map((row) => row.name) : []);
  const nameFor = (baseUrl: string) => uniqueName(nameFromUrl(baseUrl), taken);
  // The document's title names the API, else the host it serves.
  const suggested = (view: ImportReview, from: FormData) => {
    const address = view.baseUrl || stringValue(from.get('openapiUrl'));
    return uniqueName(slugName(view.title) || nameFromUrl(address) || 'api', taken);
  };
  const label = title(draft);
  const busy = reading || change.busy !== null;
  // Whether the first step reads a document.
  const reads = draft.kind === 'import' || (draft.kind === 'create' && source !== 'base');
  useEffect(() => {
    const dialog = form.current?.closest('dialog');
    if (change.busy || !dialog) return;
    const selector =
      problem || (change.last && !change.last.result.ok)
        ? '[role="alert"]'
        : preview
          ? '[data-preview]'
          : review
            ? '[data-step]'
            : 'input:not([readonly]), button[type="submit"]';
    const target = dialog.querySelector<HTMLElement>(selector);
    if (target) {
      if (target.getAttribute('role') === 'alert') target.tabIndex = -1;
      target.focus();
    }
  }, [preview, review, problem, change.last, change.busy]);
  const test = async (data: FormData) => {
    setProblem('');
    change.clear();
    if ((draft.kind === 'import' || (draft.kind === 'create' && fromSpec(data))) && !review) {
      const file = data.get('file');
      if (file && typeof file !== 'string') {
        if (file.size > 2 * 1024 * 1024) return setProblem('Choose a file up to 2 MiB.');
        setReading(true);
        try {
          data.set('document', await file.text());
          data.delete('file');
        } catch {
          return setProblem('Could not read that file. Choose another file or paste the document.');
        } finally {
          setReading(false);
        }
      }
      const body = importSource(data);
      const result = await change.run('Preview import', () =>
        draft.kind === 'import'
          ? client.post('POST /connections/{id}/import/preview', { id: draft.id }, body)
          : client.post('POST /connections/rest-import/preview', {}, body),
      );
      if (!result?.ok) return;
      const view = importReview(result.data);
      if (!view) return setProblem('The gateway did not return an import preview.');
      setReview({ source: data, view });
      return;
    }
    const selection = review ? importSelection(review.view, data) : undefined;
    if (selection) {
      if (draft.kind === 'create' && !selection.include.environments.length)
        return setProblem('Select an environment or go back and enter a fallback base URL.');
      if (!selection.include.operations.length && !selection.include.environments.length)
        return setProblem('Select at least one item to import.');
    }
    // The source step is off screen now; the review step adds the name and, for Basic, a username.
    const sent = review ? new FormData() : data;
    if (review) {
      for (const [key, value] of review.source) sent.append(key, value);
      for (const key of ['name', 'apiUser']) if (data.has(key)) sent.set(key, data.get(key) as string);
    } else if (draft.kind === 'create' && !stringValue(data.get('name')))
      data.set('name', nameFor(stringValue(data.get('baseUrl'))));
    const signed = review && draft.kind === 'create' ? addCredential(sent, review.view.signsWith) : null;
    if (signed && 'problem' in signed) return setProblem(signed.problem);
    let send: ReturnType<typeof requestFor>;
    try {
      send = requestFor(client, draft, sent, review?.view.digest, selection);
    } catch (error) {
      return setProblem(error instanceof Error ? error.message : 'Invalid fields.');
    }
    const result = await change.run('Test definition', () => send(true));
    if (!result?.ok) return;
    const plan = readDryRun(result.data);
    if (!plan) return setProblem('Missing test results. Reload the collection before trying again.');
    const selected = selection?.include;
    setPreview({
      send,
      effects: plan.effects,
      ...(signed ? { seal: (saved: unknown) => sealKey(saved, signed.credential) } : {}),
      ...(selected
        ? {
            summary: `Selected ${selected.operations.length} operations and ${selected.environments.length} environments.`,
          }
        : {}),
    });
  };
  // An import creates the collection; its key then goes to the environment calls use.
  async function sealKey(data: unknown, credential: Record<string, unknown>) {
    const id = stringValue(object(object(data)?.connection)?.id);
    const listed = await client.get('GET /connections/{id}/environments', { id }, { limit: 100 });
    if (!listed.ok) return false;
    const { items } = readEnvironments(listed.data);
    const environment = items.find((item) => item.active) ?? items[0];
    if (!environment) return false;
    const stored = await client.put(
      'PUT /connections/{id}/environments/{envId}/credential',
      { id, envId: environment.id },
      { credential, baseUrl: environment.baseUrl },
    );
    return stored.ok;
  }
  const confirm = async () => {
    if (!preview) return;
    let sealed = true;
    const result = await change.run(label, async () => {
      const answer = await preview.send(false);
      if (answer.ok && preview.seal) sealed = await preview.seal(answer.data);
      return answer;
    });
    if (!result?.ok) setPreview(null);
    else if (sealed) saved(result.data);
    else setKeyUnsaved(result.data);
  };
  if (keyUnsaved) {
    return (
      <Modal class="vault-editor" aria-labelledby="vault-heading" onClose={() => saved(keyUnsaved)} busy={false}>
        <h2 id="vault-heading">{label}</h2>
        <p class="notice notice-warn" role="alert">
          The API was added, but its key was not saved. Add it under Credentials on the collection page.
        </p>
        <div class="vault-foot">
          <button type="button" class="primary" onClick={() => saved(keyUnsaved)}>
            Open the collection
          </button>
        </div>
      </Modal>
    );
  }
  return (
    <Modal class="vault-editor" aria-labelledby="vault-heading" onClose={close} busy={busy}>
      <h2 id="vault-heading" tabIndex={-1} data-step="">
        {label}
      </h2>
      <form
        ref={form}
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (!preview && !busy) void test(new FormData(event.currentTarget));
        }}
      >
        <fieldset hidden={!!review} disabled={busy || !!preview || !!review}>
          <Fields draft={draft} source={source} choose={setSource} nameFor={nameFor} />
        </fieldset>
        {review ? (
          <fieldset disabled={busy || !!preview}>
            {draft.kind === 'create' && (
              <NewApiReview
                review={review.view}
                name={suggested(review.view, review.source)}
                keyed={!!stringValue(review.source.get('apiKey')).trim()}
              />
            )}
            <ImportChoices review={review.view} />
          </fieldset>
        ) : null}
        {problem ? (
          <p class="notice notice-warn" role="alert" tabIndex={-1}>
            {problem}
          </p>
        ) : null}
        {change.last && !change.last.result.ok ? (
          <ChangeOutcome label={change.last.label} result={change.last.result} success={() => null} />
        ) : null}
        {preview ? (
          <section class="notice" role="status" data-preview="" tabIndex={-1}>
            <strong>Test passed. Nothing saved yet.</strong>
            {preview.summary ? <p>{preview.summary}</p> : null}
            {preview.seal ? <p>Your key is sealed right after the collection is saved.</p> : null}
            <ul>
              {preview.effects.map((effect) => (
                <li key={effect}>{effectText(effect)}</li>
              ))}
            </ul>
          </section>
        ) : (
          <p class="meta vault-hint">
            {reads && !review
              ? 'Review operations and environments before saving.'
              : 'Checking does not call an endpoint or save anything.'}
          </p>
        )}
        <div class="vault-foot">
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          {preview ? (
            <>
              <button type="button" disabled={busy} onClick={() => setPreview(null)}>
                Back to edit
              </button>
              <button type="button" class="primary" disabled={busy} onClick={confirm}>
                {busy
                  ? 'Saving…'
                  : draft.kind === 'remove' || ('remove' in draft && draft.remove)
                    ? 'Confirm deletion'
                    : 'Confirm and save'}
              </button>
            </>
          ) : (
            <>
              {review ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setReview(null);
                    setProblem('');
                    change.clear();
                  }}
                >
                  Back to source
                </button>
              ) : null}
              <button class="primary" type="submit" disabled={busy}>
                {busy ? 'Checking…' : reads && !review ? 'Review import' : 'Test and preview'}
              </button>
            </>
          )}
        </div>
      </form>
    </Modal>
  );
}
