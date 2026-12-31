import type { PermissionTightenEnvelope, ToolDetail } from '@agentkit-mcp/core/console-api';
import { useEffect, useState } from 'preact/hooks';
import { ChangeOutcome, DataTable, Panel, RefreshButton, Resource, Status, useNow } from '../components.js';
import { canRun, type DbObject, databaseLink, operationNameValid } from '../databases.js';
import { policiesFor, ruleOutcome, toolInScope, toolRef } from '../exposure.js';
import { useChange, useConsole } from '../state.js';
import { ruleOf, TightenedNote } from './connection-tools.js';
import type { DatabaseContext } from './databases.js';
import { ConnectionExposure, pinTool, usePolicies, useProfiles } from './exposure.js';
import { pinState, toolNeedsReview } from './tool-state.js';
import { ToolState, ToolView } from './tool-view.js';

export function CheckFields({
  label,
  fields,
  chosen,
  onChange,
}: {
  label: string;
  fields: string[];
  chosen: string[];
  onChange: (fields: string[]) => void;
}) {
  return (
    <fieldset class="db-fields">
      <legend>{label}</legend>
      {fields.map((field) => (
        <label class="db-check" key={field}>
          <input
            type="checkbox"
            checked={chosen.includes(field)}
            onChange={(event) =>
              onChange(event.currentTarget.checked ? [...chosen, field] : chosen.filter((value) => value !== field))
            }
          />
          <code>{field}</code>
        </label>
      ))}
    </fieldset>
  );
}

function SavedRead({
  objects,
  revision,
  connection,
  tools,
  details,
  reload,
  onClose,
}: DatabaseContext & { objects: DbObject[]; revision: string; onClose: (name?: string) => void }) {
  const { client } = useConsole();
  const [name, setName] = useState('');
  const [objectName, setObjectName] = useState(objects[0]?.name);
  const [fields, setFields] = useState<string[]>([]);
  const [parameters, setParameters] = useState<string[]>([]);
  const [limit, setLimit] = useState('1');
  const change = useChange();
  const object = objects.find((o) => o.name === objectName);
  if (!object) return null;
  const duplicate = tools.some((t) => t.name === name);
  const valid =
    operationNameValid(name) &&
    !duplicate &&
    fields.length > 0 &&
    Number.isInteger(+limit) &&
    +limit >= 1 &&
    +limit <= 200;
  async function save() {
    if (!valid || change.busy) return;
    const operation = { name, version: 1, object: objectName, fields, parameters, limit: Number(limit) };
    const result = await change.run('Save tool', () =>
      client.post('POST /databases/{id}/operations', { id: connection.id }, { revision, operation }),
    );
    if (result?.ok) {
      reload();
      onClose(name);
    }
  }
  return (
    <Panel title="Create a read tool" id="db-create-tool">
      <p>
        Choose the result fields and require an exact match for each selected filter.{' '}
        {details.tenantField ? 'The tenant filter always applies.' : 'Row access depends on the database login.'}
      </p>
      <form
        aria-label="Create a read tool"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset disabled={!!change.busy} class="db-form">
          <div class="filters">
            <label class="field">
              Tool name
              <input
                value={name}
                placeholder="order_status"
                autoComplete="off"
                maxLength={63}
                required
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label class="field">
              Object
              <select
                value={objectName}
                onChange={(event) => {
                  setObjectName(event.currentTarget.value);
                  setFields([]);
                  setParameters([]);
                }}
              >
                {objects.map((item) => (
                  <option key={item.name} value={item.name}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label class="field">
              Row limit
              <input
                type="number"
                min="1"
                max="200"
                step="1"
                value={limit}
                required
                onInput={(event) => setLimit(event.currentTarget.value)}
              />
            </label>
          </div>
          {name && (!operationNameValid(name) || duplicate) && (
            <p role="alert" class="notice notice-warn">
              {duplicate
                ? 'That tool name is already in use.'
                : 'Use letters, numbers and underscores. Start with a letter or underscore. The db_ prefix is reserved.'}
            </p>
          )}
          <CheckFields
            label="Fields to return"
            fields={Object.keys(object.fields)}
            chosen={fields}
            onChange={setFields}
          />
          {Object.keys(object.filters).length > 0 && (
            <CheckFields
              label="Required filters"
              fields={Object.keys(object.filters)}
              chosen={parameters}
              onChange={setParameters}
            />
          )}
          {parameters.length === 0 && (
            <p class="notice notice-warn">
              Without filters, the tool can return any row{' '}
              {details.tenantField ? 'in this tenant' : 'visible to the database login'}, up to its row limit.
            </p>
          )}
          <p class="meta">Saving changes the source definition. Review affected tools again to publish them.</p>
          <div class="db-actions">
            <button class="primary" type="submit" disabled={!valid}>
              {change.busy ? 'Saving…' : 'Save for review'}
            </button>
            <button type="button" onClick={() => onClose()}>
              Cancel
            </button>
          </div>
        </fieldset>
        {change.last && <ChangeOutcome {...change.last} success={() => null} />}
      </form>
    </Panel>
  );
}

export function PublishedTools(props: DatabaseContext & { toolName: string | null }) {
  const { connection, details, tools, reload, toolName } = props;
  const { id } = connection;
  const { client } = useConsole();
  const now = useNow();
  const policies = usePolicies(true);
  const profiles = useProfiles(true);
  const profile = profiles.last?.data.effective;
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(toolName);
  const [created, setCreated] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const change = useChange();
  const send = async (label: string, fn: Parameters<typeof change.run>[1]) => {
    if (await change.run(label, fn)) {
      reload();
      profiles.reload();
      setCreated(null);
    }
  };
  // A link to one tool (from Advanced, or the schema) opens it here, on the page already shown.
  useEffect(() => {
    if (toolName === null) return;
    setSelected(toolName);
    document.getElementById('db-tool')?.scrollIntoView({ block: 'nearest' });
  }, [toolName]);
  const patch = (row: ToolDetail, label: string, body: Record<string, unknown>) =>
    send(label, () => client.patch('PATCH /connections/{id}/tools/{name}', { id, name: row.name }, body));
  const current = tools.find((tool) => tool.name === selected);
  const filtered = tools.filter((row) => row.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const busy = !!change.busy;
  function pinButton(tool: ToolDetail) {
    const ref = toolRef(id, tool.name);
    const pin = pinState(profile, ref);
    return (
      <button
        type="button"
        disabled={busy || !!pin.blocked}
        title={pin.blocked ?? undefined}
        onClick={() => send(pin.pinned ? 'Unpin tool' : 'Pin tool', () => pinTool(client, ref, !pin.pinned))}
      >
        {pin.pinned ? 'Unpin' : 'Pin'}
      </button>
    );
  }
  const waiting = tools.filter(toolNeedsReview).length;
  const objects = details.objects;
  const canCreate = details.managed && details.revision && objects && objects.length > 0;
  return (
    <>
      <div class="panel-head">
        <h2>Tools</h2>
        {waiting > 0 && <Status tone="warn">{waiting} awaiting review</Status>}
        <RefreshButton busy={busy} onClick={reload} />
        {canCreate && !creating && (
          <button
            type="button"
            class="primary"
            disabled={busy || !connection.enabled}
            onClick={() => {
              setCreating(true);
              setCreated(null);
              change.clear();
            }}
          >
            Create tool
          </button>
        )}
      </div>
      {!details.managed && (
        <p class="meta">
          Define new reads on your private runner. Refresh its catalog under Connection below, then review each tool
          here.
        </p>
      )}
      {creating && objects && details.revision && (
        <SavedRead
          {...props}
          objects={objects}
          revision={details.revision}
          onClose={(name) => {
            setCreating(false);
            if (name) {
              setCreated(name);
              setSelected(name);
              setFilter('');
            }
          }}
        />
      )}
      {created && (
        <p role="status" class="notice">
          Saved <code>{created}</code>. Review its definition and approve it to publish.
        </p>
      )}
      {change.last && <ChangeOutcome {...change.last} success={() => <span>{change.last?.label} completed.</span>} />}
      {current && !creating && (
        <Panel
          id="db-tool"
          title={current.name}
          actions={
            <div class="db-actions">
              {canRun(current) && pinButton(current)}
              <button type="button" onClick={() => setSelected(null)}>
                Close
              </button>
            </div>
          }
        >
          <ToolView
            tool={current}
            now={now}
            profile={profile}
            policies={policies.last?.data}
            busy={busy}
            onApprove={(fingerprint) => patch(current, `Approve ${current.name}`, { approve: true, fingerprint })}
            onQuarantine={() => patch(current, `Quarantine ${current.name}`, { quarantine: true })}
            onEnable={(enabled) => patch(current, `${enabled ? 'Enable' : 'Disable'} ${current.name}`, { enabled })}
          />
        </Panel>
      )}
      {!creating && (
        <>
          {tools.length > 4 && (
            <label class="field db-filter">
              Find a tool
              <input type="search" value={filter} onInput={(event) => setFilter(event.currentTarget.value)} />
            </label>
          )}
          <DataTable
            stack
            caption="Database tools"
            rows={filtered}
            rowKey={(row) => row.name}
            empty={
              tools.length ? 'No tools match that name.' : 'No tools yet. Verify the grant and refresh the catalog.'
            }
            columns={[
              { header: 'Tool', render: (row) => <code>{row.name}</code> },
              {
                header: 'Status',
                render: (row) =>
                  toolNeedsReview(row) ? <Status tone="warn">Review needed</Status> : <ToolState tool={row} />,
              },
              {
                header: 'Actions',
                render: (row) => (
                  <div class="db-actions">
                    {canRun(row) && (
                      <a class="button" href={databaseLink(id, 'playground', row.name)} aria-label={`Try ${row.name}`}>
                        Try
                      </a>
                    )}
                    <button
                      type="button"
                      aria-label={`Review ${row.name}`}
                      disabled={busy}
                      onClick={() => {
                        setSelected(row.name);
                        requestAnimationFrame(() =>
                          document.getElementById('db-tool')?.scrollIntoView({ block: 'nearest' }),
                        );
                      }}
                    >
                      {toolNeedsReview(row) ? 'Review' : 'Details'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        patch(row, `${row.enabled ? 'Disable' : 'Enable'} ${row.name}`, { enabled: !row.enabled })
                      }
                    >
                      {row.enabled ? 'Disable' : 'Enable'}
                    </button>
                  </div>
                ),
              },
            ]}
          />
        </>
      )}
    </>
  );
}

export function DatabasePermissions({ connection, tools, details }: DatabaseContext) {
  const { client } = useConsole();
  const { id } = connection;
  const now = useNow();
  const policies = usePolicies(true);
  const profiles = useProfiles(true);
  const profile = profiles.last?.data.effective;
  const change = useChange<PermissionTightenEnvelope>();
  const tighten = async (tool: string, mode: 'ask' | 'deny') => {
    const label = `${mode === 'ask' ? 'Always ask' : 'Block'} ${tool}`;
    if (await change.run(label, () => client.post('POST /permissions/tighten', {}, { connectionId: id, tool, mode })))
      policies.reload();
  };
  return (
    <>
      <Panel title="Permissions" id="db-permissions">
        <p>
          {details.tenantField ? (
            <>
              All clients share the same tenant filter on <code>{details.tenantField}</code>.
            </>
          ) : details.managed ? (
            'All clients share the row access of this database login.'
          ) : (
            'The private runner controls row access.'
          )}{' '}
          A blocked tool stays blocked even after approval.
        </p>
        {change.last && (
          <ChangeOutcome
            {...change.last}
            success={(data) => <TightenedNote label={change.last?.label ?? ''} data={data} />}
          />
        )}
        <Resource state={policies} now={now} label="tool policies">
          {(rules) =>
            rules.complete ? (
              <DataTable
                stack
                rows={tools}
                rowKey={(row) => row.name}
                caption="Rules for database tools"
                empty="No tools to manage."
                columns={[
                  { header: 'Tool', render: (row) => <a href={databaseLink(id, 'tools', row.name)}>{row.name}</a> },
                  {
                    header: 'Access',
                    render: (row) => {
                      if (!connection.enabled) return 'Connection disabled';
                      if (!canRun(row)) return <ToolState tool={row} />;
                      if (!profile) return 'Checking profile…';
                      if (!toolInScope(profile, id, row.name)) return 'Outside profile';
                      if (
                        ruleOutcome(policiesFor(rules.items, id, row.name), 'discover', row.risk, rules.automatic)
                          .effect === 'deny'
                      )
                        return 'Hidden';
                      return { deny: 'Blocked', approval_required: 'Asks first', allow: 'Allowed' }[ruleOf(rules, row)];
                    },
                  },
                  {
                    header: 'Restrict access',
                    render: (row) => {
                      const rule = ruleOf(rules, row);
                      return rule === 'deny' ? (
                        <span class="meta">Already blocked</span>
                      ) : (
                        <div class="db-actions">
                          {rule === 'allow' && (
                            <button type="button" disabled={!!change.busy} onClick={() => tighten(row.name, 'ask')}>
                              Always ask
                            </button>
                          )}
                          <button type="button" disabled={!!change.busy} onClick={() => tighten(row.name, 'deny')}>
                            Block
                          </button>
                        </div>
                      );
                    },
                  },
                ]}
              />
            ) : (
              <p>Some policies are unavailable. Refresh before changing access.</p>
            )
          }
        </Resource>
        <p class="meta">
          Tool rules can only be made stricter here. <a href="/console/settings/permission">Manage permission mode</a>{' '}
          for account-wide settings.
        </p>
      </Panel>
      <ConnectionExposure connectionId={id} profiles={profiles} policies={policies} />
    </>
  );
}
