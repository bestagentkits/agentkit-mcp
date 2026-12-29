import { useRef, useState } from 'preact/hooks';
import { type Definition, type Draft, definition, object, stringValue } from '../api-vault-draft.js';
import { type EnvironmentRow, type OperationRow, readOperations } from '../api-vault-views.js';
import { KeyValues, Status } from '../components.js';
import type { Tone } from '../format.js';
import { Icon } from '../icons.js';
import { capitalized } from './api-vault-browser.js';
import { policyLabels } from './api-vault-environments.js';

const stateTone = (state: string): Tone =>
  state === 'active' ? 'ok' : state === 'quarantined' ? 'warn' : state === 'stale' ? 'error' : 'unknown';

const riskLabels: Record<string, string> = {
  read: 'Read',
  write: 'Write: it changes data',
  destructive: 'Destructive: it can remove data',
  unknown: 'Unknown',
};

function Method({ value }: { value: string }) {
  return (
    <code class="vault-method" data-method={value}>
      {value}
    </code>
  );
}

interface Field {
  name: string;
  where: string;
  description: string;
  required: boolean;
}

/** The body's fields as dotted names, two levels deep; deeper shapes stay in the raw schema. */
export function bodyFields(schema: unknown, prefix = '', depth = 0): Field[] {
  const shape = object(schema);
  const properties = object(shape?.properties);
  if (!properties) return [];
  const required = Array.isArray(shape?.required) ? shape.required : [];
  return Object.entries(properties).flatMap(([key, value]) => {
    const field = object(value);
    const name = `${prefix}${key}`;
    return [
      {
        name,
        where: 'body',
        description: stringValue(field?.description) || stringValue(field?.type),
        required: required.includes(key),
      },
      ...(depth < 1 ? bodyFields(field, `${name}.`, depth + 1) : []),
    ];
  });
}

function Request({ original }: { original: Definition }) {
  const params = Array.isArray(original.parameters) ? original.parameters : [];
  const body = object(original.body);
  const fields: Field[] = [
    ...params.map((item) => {
      const param = object(item);
      return {
        name: stringValue(param?.name),
        where: stringValue(param?.in),
        description: stringValue(param?.description),
        required: param?.required === true,
      };
    }),
    ...bodyFields(body?.schema),
  ];
  return (
    <section class="vault-request-shape" aria-label="Request">
      <div class="vault-subhead">
        <h3>Request</h3>
        <span class="meta">
          {params.length} parameters · {body ? 'JSON body' : 'No body'}
        </span>
      </div>
      {fields.length ? (
        <ul class="vault-params">
          {fields.map((field) => (
            <li key={`${field.where}:${field.name}`}>
              <code>{field.name}</code>
              <span>
                {field.description || `In the ${field.where}`}
                {field.description ? <span class="meta"> · {field.where}</span> : null}
              </span>
              <span class="meta">{field.required ? 'Required' : 'Optional'}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {body?.schema ? (
        <details>
          <summary>Raw JSON schema</summary>
          <pre>{JSON.stringify(body.schema, null, 2)}</pre>
        </details>
      ) : null}
    </section>
  );
}

/** The operations of a collection: a searchable list, and the chosen one with its actions. */
export function OperationList({
  id,
  data,
  tools,
  environment,
  busy,
  offset,
  page,
  open,
  approve,
}: {
  id: string;
  data: unknown;
  tools: unknown;
  environment: EnvironmentRow | undefined;
  busy: boolean;
  offset: number;
  page: (offset: number) => void;
  open: (draft: Draft) => void;
  approve: (row: OperationRow) => void;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [selected, setSelected] = useState<string | null>(null);
  // An approved operation may no longer match the state filter; it stays listed and selected.
  const [approved, setApproved] = useState<string | null>(null);
  const detail = useRef<HTMLElement>(null);
  const view = readOperations(data, tools);
  const rows = view.items.filter(
    (row) =>
      row.name === approved ||
      ((filter === 'all' || row.state === filter) &&
        `${row.name} ${row.method} ${row.path}`.toLowerCase().includes(search.trim().toLowerCase())),
  );
  // Until the person picks one, show the first that waits for review.
  const row = rows.find((item) => item.name === selected) ?? rows.find((item) => item.fingerprint) ?? rows[0];
  const original = row ? definition(data, 'name', row.name) : null;
  return (
    <>
      <div class={view.items.length ? 'with-list vault-split' : ''}>
        {view.items.length ? (
          <div class="vault-list">
            <label class="vault-search">
              <Icon name="search" />
              <input
                type="search"
                value={search}
                onInput={(event) => {
                  setApproved(null);
                  setSearch(event.currentTarget.value);
                }}
                placeholder="Find a name, method or path"
                aria-label="Search operations on this page"
              />
            </label>
            <select
              aria-label="Review state"
              value={filter}
              onChange={(event) => {
                setApproved(null);
                setFilter(event.currentTarget.value);
              }}
            >
              <option value="all">All states</option>
              <option value="active">Active</option>
              <option value="quarantined">Quarantined</option>
              <option value="stale">Stale</option>
              <option value="unknown">Unknown</option>
            </select>
            {rows.length ? (
              <ul class="vault-operations">
                {rows.map((item) => (
                  <li key={item.name}>
                    <button
                      type="button"
                      aria-current={item.name === row?.name ? 'true' : undefined}
                      onClick={() => {
                        setSelected(item.name);
                        // On a narrow screen the detail sits below the list.
                        detail.current?.scrollIntoView({ block: 'nearest' });
                      }}
                    >
                      <Method value={item.method} />
                      <span class="vault-operation-name">
                        <strong>{item.name}</strong>
                        <code>{item.path}</code>
                      </span>
                      {item.fingerprint ? (
                        <span class="vault-review">Review</span>
                      ) : item.state !== 'active' ? (
                        <span class="meta">{capitalized(item.state)}</span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <span role="status" class="meta">
              {rows.length} of {view.items.length}{' '}
              {view.total && view.total > view.items.length ? `on this page · ${view.total} total` : 'shown'}
            </span>
          </div>
        ) : null}
        {row && original ? (
          <article class="vault-detail" ref={detail} aria-labelledby="operation-name">
            <div class="vault-detail-head">
              <div>
                <h3 id="operation-name">{row.name}</h3>
                <p class="vault-address">
                  <Method value={row.method} />
                  <code>
                    {environment?.baseUrl.replace(/\/$/, '')}
                    {row.path}
                  </code>
                </p>
              </div>
              <div class="actions">
                {row.fingerprint ? (
                  <button
                    type="button"
                    class="primary"
                    disabled={busy}
                    aria-label={`Approve ${row.name}`}
                    onClick={() => {
                      setSelected(row.name);
                      setApproved(row.name);
                      approve(row);
                    }}
                  >
                    Approve
                  </button>
                ) : null}
                {!original.protocol ? (
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Edit endpoint ${row.name}`}
                    onClick={() => open({ kind: 'operation', id, original })}
                  >
                    Edit
                  </button>
                ) : null}
                <button
                  type="button"
                  class="ghost vault-danger"
                  disabled={busy}
                  aria-label={`Delete endpoint ${row.name}`}
                  onClick={() => open({ kind: 'operation', id, original, remove: true })}
                >
                  Delete
                </button>
              </div>
            </div>
            {/* Who edited it is not reported, so the rule is said here rather than found out by a refusal. */}
            {row.fingerprint ? (
              <p class="meta vault-rule-line">
                This console cannot approve a change that only it made. Another sign-in of yours can.
              </p>
            ) : null}
            {stringValue(original.description) ? <p>{stringValue(original.description)}</p> : null}
            <KeyValues
              items={[
                [
                  'State',
                  <Status key="state" tone={stateTone(row.state)}>
                    {capitalized(row.state)}
                  </Status>,
                ],
                ['Risk', riskLabels[row.risk] ?? row.risk],
                ...(environment
                  ? [
                      [`In ${environment.name}`, policyLabels[environment.invoke] ?? environment.invoke] as [
                        string,
                        string,
                      ],
                    ]
                  : []),
                ...(original.protocol ? [['Protocol', 'GraphQL'] as [string, string]] : []),
              ]}
            />
            <Request original={original} />
          </article>
        ) : (
          <p class="empty-state">
            {view.items.length
              ? 'No matching endpoints on this page.'
              : 'No operations yet. Add an endpoint or import a definition.'}
          </p>
        )}
      </div>
      {offset > 0 || view.nextOffset !== null ? (
        <nav class="vault-pages" aria-label="Endpoint pages">
          {offset > 0 ? (
            <button type="button" disabled={busy} onClick={() => page(Math.max(0, offset - 100))}>
              Previous page
            </button>
          ) : null}
          {view.nextOffset !== null ? (
            <button type="button" disabled={busy} onClick={() => page(view.nextOffset ?? 0)}>
              Next page
            </button>
          ) : null}
        </nav>
      ) : null}
      {view.dropped ? <p class="meta">{view.dropped} operations could not be read by this console version.</p> : null}
    </>
  );
}
