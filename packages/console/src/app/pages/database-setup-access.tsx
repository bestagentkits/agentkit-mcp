import { useState } from 'preact/hooks';
import { type InputEvent, Panel, Status } from '../components.js';
import { Icon } from '../icons.js';
import {
  type Access,
  type Engine,
  type InspectedObject,
  initialAccess,
  type ToolGrant,
  toggleField,
  toolGrant,
} from './database-setup-model.js';

interface FieldAccessProps {
  name: string;
  engine: Engine;
  objects: InspectedObject[];
  busy: string | null;
  onBack: () => void;
  onCancel: () => void;
  onSave: (grant: ToolGrant) => void;
}

export function FieldAccess({ name, engine, objects, busy, onBack, onCancel, onSave }: FieldAccessProps) {
  const [access, setAccess] = useState(initialAccess);
  const [search, setSearch] = useState('');
  const update = (patch: Partial<Access>) => setAccess({ ...access, ...patch });
  const tenantOptions = [
    ...new Set(
      objects.flatMap((object) => Object.keys(object.fields).filter((field) => object.fields[field] === 'string')),
    ),
  ].sort();
  const tenant = access.roleOnly ? '' : access.tenantField;
  const available = objects.filter((obj) => !tenant || obj.fields[tenant] === 'string');
  const shown = available.filter((obj) => obj.name.toLowerCase().includes(search.trim().toLowerCase()));
  const grant = toolGrant(engine, access);
  const changeScope = (field: string, roleOnly: boolean) => {
    setSearch('');
    update({ roleOnly, tenantField: field, tenant: '', objects: [] });
  };
  const noun = engine === 'mongodb' ? 'collections' : 'tables and views';
  return (
    <Panel id="db-setup-access" title="Field access" actions={<Status tone="ok">Step 2 of 2</Status>}>
      <form
        aria-label="Database access"
        onSubmit={(e) => {
          e.preventDefault();
          if (grant.value && !busy) onSave(grant.value);
        }}
      >
        <fieldset disabled={!!busy} class="db-setup-fields">
          <p class="db-setup-note">
            <Icon name="check-circle" />
            <span>
              Connected to <strong>{name}</strong>. Choose which fields may leave your database. Tools stay off until
              you approve them.
            </span>
          </p>
          <h3>Row access</h3>
          <div class="db-setup-pair">
            <label class="field">
              Tenant field
              <select
                disabled={access.roleOnly}
                value={tenant}
                onChange={(e: InputEvent) => changeScope(e.currentTarget.value, false)}
              >
                <option value="">Choose a text field</option>
                {tenantOptions.map((field) => (
                  <option key={field} value={field}>
                    {field}
                  </option>
                ))}
              </select>
            </label>
            <label class="field">
              Tenant value
              <input
                disabled={access.roleOnly || !tenant}
                required
                maxLength={256}
                value={access.tenant}
                placeholder="Exact match"
                onInput={(e: InputEvent) => update({ tenant: e.currentTarget.value })}
                autocomplete="off"
                spellcheck={false}
              />
            </label>
          </div>
          <label class="field field-check">
            <input
              type="checkbox"
              checked={access.roleOnly}
              onChange={(e) => changeScope('', e.currentTarget.checked)}
            />
            Allow all rows the database role can read
          </label>
          <p class="meta">
            {access.roleOnly
              ? 'Every approved client can access matching rows across tenants.'
              : 'The tenant field stays hidden. Only objects with this text field are available.'}{' '}
            Changing row access resets selected fields.
          </p>
          <h3>Query tools</h3>
          <fieldset class="db-setup-modes" aria-label="Query tools">
            <button type="button" aria-pressed={!access.lookup} onClick={() => update({ lookup: false })}>
              Structured reads
            </button>
            <button type="button" aria-pressed={access.lookup} onClick={() => update({ lookup: true })}>
              Saved lookup
            </button>
          </fieldset>
          {access.lookup ? (
            <>
              <p class="meta">
                Publish one named operation on one object. All selected filters are required. Only the named tool will
                be available.
              </p>
              <div class="db-setup-pair">
                <label class="field">
                  Tool name
                  <input
                    value={access.operation}
                    required
                    maxLength={63}
                    placeholder="order_status"
                    spellcheck={false}
                    onInput={(e: InputEvent) => update({ operation: e.currentTarget.value })}
                  />
                </label>
                <label class="field">
                  Row limit
                  <input
                    type="number"
                    value={access.limit || ''}
                    required
                    min={1}
                    max={200}
                    onInput={(e: InputEvent) => update({ limit: Number(e.currentTarget.value) })}
                  />
                </label>
              </div>
            </>
          ) : (
            <div>
              <p class="meta">Agents may read the selected fields without a filter, up to 200 rows per request.</p>
              <label class="field field-check">
                <input
                  type="checkbox"
                  checked={access.metadata}
                  onChange={(e) => update({ metadata: e.currentTarget.checked })}
                />
                Let agents discover the selected objects and field names
              </label>
              {engine === 'mongodb' && (
                <label class="field field-check">
                  <input
                    type="checkbox"
                    checked={access.aggregate}
                    onChange={(e) => update({ aggregate: e.currentTarget.checked })}
                  />
                  Allow document counts grouped by one selected field
                </label>
              )}
            </div>
          )}
          <h3>Choose fields</h3>
          {!tenant && !access.roleOnly ? (
            <p class="meta">Choose row access above to see eligible {noun}.</p>
          ) : (
            <>
              <p class="meta">
                Return fields appear in results. Filters accept exact matches and can stay out of the result.
              </p>
              {available.length > 5 && (
                <label class="field">
                  Search {noun}
                  <input type="search" value={search} onInput={(e: InputEvent) => setSearch(e.currentTarget.value)} />
                </label>
              )}
              {shown.length === 0 && <p class="meta">No matching {noun}.</p>}
              <div class="db-setup-objects">
                {shown.map((item, i) => {
                  const selected = access.objects.find((x) => x.name === item.name);
                  const fields = Object.entries(item.fields).filter(([f]) => f.toLowerCase() !== tenant.toLowerCase());
                  if (!fields.length)
                    return (
                      <p key={item.name} class="meta">
                        {item.name} has no other readable fields.
                      </p>
                    );
                  return (
                    <details key={item.name} open={i === 0}>
                      <summary>
                        <code>{item.name}</code>
                        <span class="meta">
                          {selected
                            ? `${Object.keys(selected.fields).length} returned · ${Object.keys(selected.filters).length} filters`
                            : `${fields.length} fields`}
                        </span>
                      </summary>
                      <div class="db-setup-row meta" aria-hidden="true">
                        <span>Field</span>
                        <span>Return</span>
                        <span>Filter</span>
                      </div>
                      {fields.map(([field, type]) => (
                        <div key={field} class="db-setup-row">
                          <span>
                            <code>{field}</code> <span class="meta">{type}</span>
                          </span>
                          {(['fields', 'filters'] as const).map((mode) => (
                            <label key={mode}>
                              <input
                                type="checkbox"
                                aria-label={`${mode === 'fields' ? 'Return' : 'Filter'} ${item.name}.${field}`}
                                checked={!!selected && Object.hasOwn(selected[mode], field)}
                                onChange={() => update({ objects: toggleField(access.objects, item, field, mode) })}
                              />
                            </label>
                          ))}
                        </div>
                      ))}
                    </details>
                  );
                })}
              </div>
              {!!access.objects.length && (
                <p class="meta">
                  Included {noun} · {access.objects.map((obj) => obj.name).join(', ')}
                </p>
              )}
            </>
          )}
          <p role="status" class={grant.value ? 'notice' : 'meta'}>
            {grant.value ? `Ready for review after saving · ${grant.value.tools.join(', ')}` : grant.error}
          </p>
          <div class="actions">
            <button class="primary" type="submit" disabled={!grant.value || !!busy} aria-busy={!!busy}>
              {busy ?? 'Save connection'}
            </button>
            <button type="button" onClick={onBack}>
              Edit details
            </button>
            <button type="button" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </fieldset>
      </form>
    </Panel>
  );
}
