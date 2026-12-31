import { useRef, useState } from 'preact/hooks';
import { type Definition, type Draft, definition, object, stringValue } from '../api-vault-draft.js';
import { type EnvironmentRow, type OperationRow, readOperations } from '../api-vault-views.js';
import { KeyValues, Status } from '../components.js';
import { Icon } from '../icons.js';
import { policyLabels } from './api-vault-environments.js';
import { type Sender, SendPanel } from './api-vault-send.js';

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

function OnSwitch({ row, busy, change }: { row: OperationRow; busy: boolean; change: (row: OperationRow) => void }) {
  return (
    <input
      type="checkbox"
      class="switch"
      role="switch"
      aria-label={`Agents may call ${row.name}`}
      aria-checked={row.on}
      checked={row.on}
      disabled={busy || row.state === 'stale'}
      onChange={() => change(row)}
    />
  );
}

/** Whether every word typed is somewhere in the name, method, path or description. */
export function matches(row: OperationRow, search: string): boolean {
  const text = `${row.name} ${row.method} ${row.path} ${row.summary}`.toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** The operations of a collection: a searchable list with switches, and the chosen one with its actions. */
export function OperationList({
  id,
  data,
  tools,
  environment,
  busy,
  open,
  setEnabled,
  sender,
}: {
  id: string;
  data: unknown;
  tools: unknown;
  environment: EnvironmentRow | undefined;
  busy: boolean;
  open: (draft: Draft) => void;
  setEnabled: (rows: OperationRow[], enabled: boolean) => void;
  sender: Sender;
}) {
  const [search, setSearch] = useState('');
  const [method, setMethod] = useState('all');
  const [filter, setFilter] = useState('all');
  const [selected, setSelected] = useState<string | null>(null);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const detail = useRef<HTMLElement>(null);
  const view = readOperations(data, tools);
  const methods = [...new Set(view.items.map((row) => row.method))].sort();
  const rows = view.items.filter(
    (row) =>
      (method === 'all' || row.method === method) &&
      // One just switched stays in view under "On" or "Off", so the next click hits what was read.
      (filter === 'all' || (filter === 'on') === row.on || row.name === selected) &&
      matches(row, search),
  );
  // The detail follows the filtered list, so a search shows what it found.
  const row = rows.find((item) => item.name === selected) ?? rows[0];
  const original = row ? definition(data, 'name', row.name) : null;
  // Bulk actions touch only what is both ticked and shown.
  const picked = rows.filter((item) => checked.has(item.name));
  const on = picked.filter((item) => !item.on && item.state !== 'stale');
  const off = picked.filter((item) => item.on);
  const risky = on.filter((item) => item.risk !== 'read').length;
  const toggle = (name: string, value: boolean) => {
    const next = new Set(checked);
    if (value) next.add(name);
    else next.delete(name);
    setChecked(next);
  };
  const flip = (item: OperationRow) => {
    setSelected(item.name);
    setEnabled([item], !item.on);
  };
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
                onInput={(event) => setSearch(event.currentTarget.value)}
                placeholder="Search name, path or description"
                aria-label="Search endpoints"
              />
            </label>
            <div class="vault-filters">
              <select aria-label="Method" value={method} onChange={(event) => setMethod(event.currentTarget.value)}>
                <option value="all">All methods</option>
                {methods.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
              <select
                aria-label="Switch"
                value={filter}
                onChange={(event) => {
                  setFilter(event.currentTarget.value);
                  setSelected(null);
                }}
              >
                <option value="all">On and off</option>
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            </div>
            <div class="vault-bulk">
              <label>
                <input
                  type="checkbox"
                  aria-label="Select all shown endpoints"
                  ref={(box) => {
                    if (box) box.indeterminate = picked.length > 0 && picked.length < rows.length;
                  }}
                  checked={rows.length > 0 && picked.length === rows.length}
                  onChange={(event) =>
                    setChecked(new Set(event.currentTarget.checked ? rows.map((item) => item.name) : []))
                  }
                />
                <span role="status">
                  {picked.length ? `${picked.length} selected` : `${rows.length} of ${view.items.length}`}
                </span>
              </label>
              {picked.length ? (
                <span class="actions">
                  <button type="button" disabled={busy || !on.length} onClick={() => setEnabled(on, true)}>
                    Switch on {on.length}
                  </button>
                  <button type="button" disabled={busy || !off.length} onClick={() => setEnabled(off, false)}>
                    Switch off {off.length}
                  </button>
                </span>
              ) : null}
              {risky ? <p class="meta">{risky} of those to switch on can change or remove data.</p> : null}
            </div>
            <ul class="vault-operations">
              {rows.map((item) => (
                <li key={item.name}>
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.name}`}
                    checked={checked.has(item.name)}
                    onChange={(event) => toggle(item.name, event.currentTarget.checked)}
                  />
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
                  </button>
                  <OnSwitch row={item} busy={busy} change={flip} />
                </li>
              ))}
            </ul>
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
                <span class="vault-switch">
                  <OnSwitch row={row} busy={busy} change={flip} />
                  {row.on ? 'On' : 'Off'}
                </span>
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
            {stringValue(original.description) ? <p>{stringValue(original.description)}</p> : null}
            <KeyValues
              items={[
                [
                  'Agents',
                  <Status key="state" tone={row.on ? 'ok' : 'unknown'}>
                    {row.on ? 'Can call it' : 'Cannot call it'}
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
            <SendPanel key={row.name} row={row} original={original} environment={environment} sender={sender} />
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
      {view.dropped ? <p class="meta">{view.dropped} operations could not be read by this console version.</p> : null}
    </>
  );
}
