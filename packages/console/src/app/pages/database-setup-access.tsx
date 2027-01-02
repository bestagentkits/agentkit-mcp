import { useState } from 'preact/hooks';
import { type InputEvent, Panel, Status } from '../components.js';
import { Icon } from '../icons.js';
import { AccessLevels, AskFirst } from './database-access.js';
import {
  type Access,
  defaultSelection,
  type Engine,
  fieldsOf,
  type InspectedObject,
  initialAccess,
  levelFor,
  levelsFor,
  MAX_OBJECTS,
  type SelectedObject,
  scopedSelection,
  selectAll,
  type ToolGrant,
  toggleField,
  toggleShared,
  toolGrant,
  wholeObject,
} from './database-setup-model.js';

interface FieldAccessProps {
  name: string;
  engine: Engine;
  objects: InspectedObject[];
  busy: string | null;
  onBack: () => void;
  onCancel: () => void;
  onSave: (grant: ToolGrant, ask: boolean) => void;
}

export function FieldAccess({ name, engine, objects, busy, onBack, onCancel, onSave }: FieldAccessProps) {
  const [access, setAccess] = useState(() => ({ ...initialAccess(), objects: defaultSelection(objects, '') }));
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState('');
  const [structured, setStructured] = useState<SelectedObject[]>([]);
  const [ask, setAsk] = useState(false);
  const update = (patch: Partial<Access>) => setAccess({ ...access, ...patch });
  const tenantOptions = [
    ...new Set(
      objects.flatMap((object) => Object.keys(object.fields).filter((field) => object.fields[field] === 'string')),
    ),
  ].sort();
  const tenant = access.tenantField;
  const available = objects.filter((obj) => !tenant || obj.fields[tenant] === 'string');
  const shown = available.filter((obj) => obj.name.toLowerCase().includes(search.trim().toLowerCase()));
  const grant = toolGrant(engine, access);
  const full = access.objects.length >= MAX_OBJECTS;
  const noun = engine === 'mongodb' ? 'collections' : 'tables';
  const level = levelFor(engine, access);
  const everything = level === 'full';
  const writes = level !== 'read' && engine !== 'sqlite';
  const all = everything || (access.allTables && !access.lookup);
  const changeScope = (field: string) => {
    setSearch('');
    update({
      roleOnly: !field,
      tenantField: field,
      tenant: '',
      objects: scopedSelection(access.objects, objects, field),
    });
    setStructured(scopedSelection(structured, objects, field));
  };
  const changeMode = (lookup: boolean) => {
    if (lookup === access.lookup) return;
    if (lookup) setStructured(access.objects);
    update({ lookup, objects: lookup ? [] : structured });
  };
  const toggleObject = (item: InspectedObject, on: boolean) => {
    const rest = access.objects.filter((x) => x.name !== item.name);
    const whole = on ? wholeObject(item, tenant) : undefined;
    update({ objects: whole ? [...rest, whole] : rest });
    if (on && !whole) setOpen(item.name);
  };
  return (
    <Panel id="db-setup-access" title="What agents can do" actions={<Status tone="ok">Step 2 of 2</Status>}>
      <form
        aria-label="Database access"
        // Enter in the search box or on a checkbox must not save: only the button does.
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault();
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (grant.value && !busy) onSave(grant.value, writes && ask);
        }}
      >
        <fieldset disabled={!!busy} class="db-setup-fields">
          <p class="db-setup-note">
            <Icon name="check-circle" />
            <span>
              Connected to <strong>{name}</strong>.{' '}
              {everything
                ? `Agents get every one of the ${noun}.`
                : all
                  ? `Agents get every one of the ${noun}, except fields that look like passwords, tokens or keys.`
                  : access.lookup
                    ? `Pick one of the ${noun}, the fields to return and the fields to search by.`
                    : access.objects.length
                      ? `Your ${noun} are ticked, except fields that look like passwords, tokens or keys. Check the list, then save.`
                      : `Tick the ${noun} agents may use.`}{' '}
              {tenant && 'Only rows for your tenant are used. '}Saving turns this on.
            </span>
          </p>
          <AccessLevels
            engine={engine}
            value={level}
            available={levelsFor(engine, access)}
            unavailable="Needs all rows and structured reads (see More options)."
            onChange={(next) => update({ level: next })}
          />
          {writes && <AskFirst checked={ask} onChange={setAsk} />}
          {!access.lookup && !everything && (
            <label class="field field-check">
              <input
                type="checkbox"
                checked={access.allTables}
                onChange={(e) => update({ allTables: e.currentTarget.checked })}
              />
              All {noun}, including ones added later (no limit)
            </label>
          )}
          {!all && (
            <>
              <div class="db-setup-toolbar">
                <strong>
                  {access.objects.length} of {available.length} {noun} selected
                </strong>
                {!access.lookup && (
                  <>
                    <button
                      type="button"
                      onClick={() => update({ objects: selectAll(access.objects, available, tenant) })}
                    >
                      Select all
                    </button>
                    <button type="button" onClick={() => update({ objects: [] })}>
                      Clear
                    </button>
                  </>
                )}
              </div>
              {!access.lookup && available.length > MAX_OBJECTS && (
                <p class="meta">
                  One connection holds up to {MAX_OBJECTS} {noun}. Untick some to pick others.
                </p>
              )}
              {available.length > 5 && (
                <label class="field">
                  Search {noun}
                  <input type="search" value={search} onInput={(e: InputEvent) => setSearch(e.currentTarget.value)} />
                </label>
              )}
              {shown.length === 0 && <p class="meta">No matching {noun}.</p>}
              <ul class="db-setup-objects">
                {shown.map((item) => {
                  const selected = access.objects.find((x) => x.name === item.name);
                  const { all, safe } = fieldsOf(item, tenant);
                  const count = selected ? Object.keys(selected.fields).length : all.length;
                  const expanded = open === item.name;
                  return (
                    <li key={item.name}>
                      <div class="db-setup-object">
                        {access.lookup ? (
                          <code>{item.name}</code>
                        ) : (
                          <label class="field field-check">
                            <input
                              type="checkbox"
                              checked={!!selected}
                              disabled={!all.length || (!selected && full)}
                              onChange={(e) => toggleObject(item, e.currentTarget.checked)}
                            />
                            <code>{item.name}</code>
                          </label>
                        )}
                        <span class="meta">
                          {selected ? `${count} of ${all.length}` : all.length} fields
                          {!selected && safe.length < all.length && ` · ${all.length - safe.length} private`}
                        </span>
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-label={`Fields of ${item.name}`}
                          disabled={!all.length}
                          onClick={() => setOpen(expanded ? '' : item.name)}
                        >
                          Fields
                        </button>
                      </div>
                      {expanded && (
                        <div class={access.lookup ? 'db-setup-columns lookup' : 'db-setup-columns'}>
                          {access.lookup && (
                            <div class="db-setup-row meta" aria-hidden="true">
                              <span>Field</span>
                              <span>Return</span>
                              <span>Search by</span>
                            </div>
                          )}
                          {all.map((field) => (
                            <div key={field} class="db-setup-row">
                              <span>
                                <code>{field}</code> <span class="meta">{item.fields[field]}</span>
                              </span>
                              {(access.lookup ? (['fields', 'filters'] as const) : (['fields'] as const)).map(
                                (mode) => (
                                  <label key={mode}>
                                    <input
                                      type="checkbox"
                                      aria-label={`${mode === 'fields' ? 'Return' : 'Filter'} ${item.name}.${field}`}
                                      checked={!!selected && Object.hasOwn(selected[mode], field)}
                                      disabled={!selected && full}
                                      onChange={() =>
                                        update({
                                          objects: access.lookup
                                            ? toggleField(access.objects, item, field, mode)
                                            : toggleShared(access.objects, item, field),
                                        })
                                      }
                                    />
                                  </label>
                                ),
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          <details class="db-setup-more">
            <summary>More options</summary>
            <div class="db-setup-pair">
              <label class="field">
                Rows agents can use
                <select value={tenant} onChange={(e: InputEvent) => changeScope(e.currentTarget.value)}>
                  <option value="">All rows this login can see</option>
                  {tenantOptions.map((field) => (
                    <option key={field} value={field}>
                      Only one tenant, by {field}
                    </option>
                  ))}
                </select>
              </label>
              {tenant && (
                <label class="field">
                  Tenant value
                  <input
                    required
                    maxLength={256}
                    value={access.tenant}
                    placeholder="Exact match"
                    onInput={(e: InputEvent) => update({ tenant: e.currentTarget.value })}
                    autocomplete="off"
                    spellcheck={false}
                  />
                </label>
              )}
            </div>
            <fieldset class="db-setup-modes" aria-label="Query kinds">
              <button type="button" aria-pressed={!access.lookup} onClick={() => changeMode(false)}>
                Structured reads
              </button>
              <button type="button" aria-pressed={access.lookup} onClick={() => changeMode(true)}>
                Saved lookup
              </button>
            </fieldset>
            {access.lookup ? (
              <>
                <p class="meta">
                  Publish one named operation on one object. All fields to search by are required. Only the named query
                  will be available.
                </p>
                <div class="db-setup-pair">
                  <label class="field">
                    Query name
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
              <>
                <p class="meta">Agents may read the shared fields without a filter, up to 200 rows per request.</p>
                {!all && (
                  <label class="field field-check">
                    <input
                      type="checkbox"
                      checked={access.metadata}
                      onChange={(e) => update({ metadata: e.currentTarget.checked })}
                    />
                    Let agents discover the selected objects and field names
                  </label>
                )}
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
              </>
            )}
          </details>
          <p role="status" class="meta">
            {grant.error}
          </p>
          <div class="actions">
            <button class="primary" type="submit" disabled={!grant.value || !!busy} aria-busy={!!busy}>
              {busy ?? 'Save and turn on'}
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
