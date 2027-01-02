import type { ToolDetail } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { CopyPrompt, DataTable, Panel, RefreshButton } from '../components.js';
import { type DatabaseResult, equalityFilters, runDatabaseRead } from '../database-query.js';
import {
  canRun,
  databaseLink,
  namedObjects,
  namedTypes,
  objectOf,
  projectedFields,
  schemaFields,
  strings,
} from '../databases.js';
import { formatDuration, holds } from '../format.js';
import { approvalLink } from '../links.js';
import { href, navigate, segment } from '../router.js';
import { useConsole } from '../state.js';
import { CheckFields } from './database-tools.js';
import type { DatabaseContext } from './databases.js';

type Data = Record<string, unknown>;
type Fields = Record<string, string>;
type ReadContext = DatabaseContext & { tool: ToolDetail };

function ColumnTable({ fields, filters }: { fields: Fields; filters: Fields }) {
  const columns = [...new Set([...Object.keys(fields), ...Object.keys(filters)])];
  return (
    <DataTable
      caption="Field access"
      stack
      rows={columns}
      rowKey={(name) => name}
      empty="No field metadata in the catalog."
      columns={[
        { header: 'Field', render: (name) => <code>{name}</code> },
        { header: 'Type', render: (name) => (Object.hasOwn(fields, name) ? fields[name] : filters[name]) },
        { header: 'Return', render: (name) => (Object.hasOwn(fields, name) ? 'Yes' : 'No') },
        { header: 'Filter', render: (name) => (Object.hasOwn(filters, name) ? 'Exact match' : '—') },
      ]}
    />
  );
}

function ReadData({ data }: { data: Data }) {
  if (Array.isArray(data.objects)) {
    const objects = strings(data.objects);
    return (
      <>
        <DataTable
          caption="Approved objects"
          rows={objects}
          rowKey={(name) => name}
          empty="No objects returned."
          columns={[{ header: 'Object', render: (name) => <code>{name}</code> }]}
        />
        {typeof data.next === 'string' && (
          <p class="meta">
            More tables follow <code>{data.next}</code>.
          </p>
        )}
      </>
    );
  }
  if (typeof data.object === 'string')
    return (
      <>
        <h3>{data.object}</h3>
        <ColumnTable fields={namedTypes(data.fields)} filters={namedTypes(data.filters)} />
      </>
    );
  const rows = (Array.isArray(data.rows) ? data.rows : []).map((row, index) => ({
    id: String(index),
    values: objectOf(row),
  }));
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row.values)))];
  const meta = objectOf(data.meta);
  return (
    <>
      <p role="status">
        {rows.length} {rows.length === 1 ? 'row' : 'rows'}
        {typeof meta.executionMs === 'number' && <> · Executed in {formatDuration(meta.executionMs)}</>}
        {typeof meta.filteringMs === 'number' && <> · Filtered in {formatDuration(meta.filteringMs)}</>}
      </p>
      {meta.truncated === true && (
        <p class="notice notice-warn">Results were truncated. Narrow your filters to read a smaller set.</p>
      )}
      <DataTable
        caption="Query results"
        stack
        rows={rows}
        rowKey={(row) => row.id}
        empty="No rows matched."
        columns={columns.map((header) => ({
          header,
          render: (row: (typeof rows)[number]) => {
            const value = Object.hasOwn(row.values, header) ? row.values[header] : null;
            return value === null ? (
              <span class="meta">NULL</span>
            ) : typeof value === 'object' ? (
              JSON.stringify(value)
            ) : (
              String(value)
            );
          },
        }))}
      />
    </>
  );
}

function Result({ result }: { result: DatabaseResult }) {
  const { session } = useConsole();
  if (result.kind === 'approval') {
    const url = approvalLink(session, result.id);
    return (
      <p class="notice notice-warn" role="status">
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer">
            Review the approval request
          </a>
        ) : (
          'Approval required.'
        )}{' '}
        After approval, repeat with the same account and arguments.
      </p>
    );
  }
  return (
    <div class="db-result">
      {result.kind === 'error' ? (
        <p class="notice notice-warn" role="alert">
          {result.message}
        </p>
      ) : (
        <ReadData data={result.data} />
      )}
      {(result.invocation || result.trace) && (
        <div class="db-actions meta">
          {result.invocation && (
            <span>
              Invocation <code>{result.invocation}</code>
            </span>
          )}
          {result.trace && holds(session.scopes, 'observability:read') && (
            <a href={href(`/observability/traces/${segment(result.trace)}`)}>Open trace</a>
          )}
        </div>
      )}
    </div>
  );
}

/** A token belongs to one submit only. Stop outstanding reads and discard rows when leaving this view. */
function RunRead({
  connection,
  tool,
  args,
  children,
  label = 'Run query',
}: ReadContext & { args: Data | null; children?: ComponentChildren; label?: string }) {
  const { session } = useConsole();
  const secret = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<{ input: string; result: DatabaseResult } | null>(null);
  const input = JSON.stringify(args);
  const result = answer?.input === input ? answer.result : null;
  useEffect(() => {
    function clear() {
      active.current?.abort();
      if (secret.current) secret.current.value = '';
      setAnswer(null);
    }
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      active.current?.abort();
      active.current = null;
    };
  }, []);
  if (window.isSecureContext === false)
    return (
      <p class="notice notice-warn" role="alert">
        Open the dashboard over HTTPS or on localhost before entering an MCP access token.
      </p>
    );
  async function run() {
    if (!args || !secret.current || active.current) return;
    const token = secret.current.value.trim();
    secret.current.value = '';
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setAnswer(null);
    const timer = setTimeout(() => controller.abort(), 60_000);
    const value = await runDatabaseRead({
      tool,
      connection,
      args,
      token,
      subject: session.subject,
      signal: controller.signal,
      ...(result?.kind === 'approval' ? { approvalId: result.id } : {}),
    });
    clearTimeout(timer);
    if (active.current === controller) {
      active.current = null;
      setBusy(false);
      setAnswer({ input, result: value });
    }
  }
  return (
    <form
      autoComplete="off"
      aria-label={label}
      onSubmit={(event) => {
        event.preventDefault();
        void run();
      }}
    >
      <fieldset disabled={busy} class="db-form">
        {children}
        <div class="db-token">
          <label class="field">
            MCP access token
            <input
              type="password"
              autoComplete="off"
              required
              ref={secret}
              spellcheck={false}
              placeholder="Access token for this account"
            />
          </label>
          <p class="meta">
            Use a separate token with <code>mcp:discover</code> and <code>mcp:invoke</code>. It is cleared on
            submission. Your dashboard session cannot run queries.
          </p>
        </div>
      </fieldset>
      <div class="db-actions">
        <button type="submit" class="primary" disabled={busy || !args}>
          {busy ? 'Running…' : result?.kind === 'approval' ? 'Repeat approved call' : label}
        </button>
        {busy && (
          <button type="button" onClick={() => active.current?.abort()}>
            Cancel
          </button>
        )}
        {result && (
          <button type="button" onClick={() => setAnswer(null)}>
            Clear result
          </button>
        )}
        <a href={databaseLink(connection.id, 'activity')}>Activity and traces</a>
      </div>
      {result && <Result result={result} />}
    </form>
  );
}

function ObjectPicker({ names, value, select }: { names: string[]; value: string; select: (name: string) => void }) {
  return (
    <label class="field">
      Object
      <select value={value} onChange={(event) => select(event.currentTarget.value)}>
        {names.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function SchemaExplorer(props: DatabaseContext) {
  const { connection, details, tools, reload } = props;
  const names = details.objects?.map((object) => object.name) ?? namedObjects(tools);
  const [chosen, setChosen] = useState('');
  const name = details.allTables ? chosen.trim() : names.includes(chosen) ? chosen : (names[0] ?? '');
  const object = details.objects?.find((item) => item.name === name);
  const saved = tools.filter(
    (tool) =>
      !tool.name.startsWith('db_') &&
      (!details.managed || details.operations?.some((op) => op.name === tool.name && op.object === name)),
  );
  const live = tools.filter((tool) => ['db_describe', 'db_list_objects'].includes(tool.name) && canRun(tool));
  const [query, setQuery] = useState('');
  const tool = live.find((t) => t.name === query) ?? live.find((t) => t.name === 'db_describe') ?? live[0];
  const describe = tool?.name === 'db_describe';
  return (
    <>
      <Panel title="Schema" id="db-schema" actions={<RefreshButton busy={false} onClick={reload} />}>
        {names.length > 0 && <ObjectPicker names={names} value={name} select={setChosen} />}
        {details.allTables && (
          <>
            <p class="meta">This connection shares every table its login can read, including new ones.</p>
            <label class="field">
              Table name
              <input value={chosen} maxLength={63} onInput={(event) => setChosen(event.currentTarget.value)} />
            </label>
          </>
        )}
        {details.tenantField && (
          <p class="meta">
            The runner applies the tenant filter on <code>{details.tenantField}</code> to every read.
          </p>
        )}
        {object ? (
          <ColumnTable fields={object.fields} filters={object.filters} />
        ) : (
          <p class="meta">
            Only metadata in the runner’s catalog is visible here. Use an approved discovery query below for live
            details.
          </p>
        )}
        {saved.length > 0 && (
          <>
            <h3>Saved reads</h3>
            <DataTable
              caption="Read schemas"
              stack
              rows={saved}
              rowKey={(item) => item.name}
              empty=""
              columns={[
                {
                  header: 'Query',
                  render: (item) => <a href={databaseLink(connection.id, 'tools', item.name)}>{item.name}</a>,
                },
                {
                  header: 'Parameters',
                  render: (item) =>
                    Object.entries(schemaFields(item.inputSchema))
                      .map(([key, type]) => `${key} (${type})`)
                      .join(', ') || 'None',
                },
                {
                  header: 'Returns',
                  render: (item) => Object.keys(projectedFields(item)).join(', ') || 'See definition',
                },
              ]}
            />
          </>
        )}
      </Panel>
      <Panel title="Live discovery" id="db-discovery">
        {tool && connection.enabled ? (
          <>
            <label class="field">
              Discovery query
              <select value={tool.name} onChange={(event) => setQuery(event.currentTarget.value)}>
                {live.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <RunRead
              {...props}
              key={tool.fingerprint + name}
              tool={tool}
              label={describe ? `Describe ${name}` : 'List objects'}
              args={describe ? (name ? { object: name } : null) : {}}
            />
          </>
        ) : (
          <p>
            Enable this connection and approve <code>db_describe</code> or <code>db_list_objects</code> in{' '}
            <a href={databaseLink(connection.id, 'tools')}>the query list</a> to inspect live metadata.
          </p>
        )}
      </Panel>
    </>
  );
}

function SavedQuery(props: ReadContext) {
  const [inputs, setInputs] = useState<Fields>({});
  const params = Object.entries(schemaFields(props.tool.inputSchema));
  const values = params.map(([key, type]) => {
    const raw = Object.hasOwn(inputs, key) ? inputs[key] : '';
    return [key, type === 'number' ? Number(raw) : type === 'boolean' ? raw === 'true' : raw];
  });
  const set = (key: string, value: string) => setInputs({ ...inputs, [key]: value });
  return (
    <RunRead {...props} args={Object.fromEntries(values)}>
      {params.length ? (
        <div class="filters">
          {params.map(([key, type], index) => (
            <label class="field" key={key} for={`db-param-${index}`}>
              {key}
              {type === 'boolean' ? (
                <select
                  id={`db-param-${index}`}
                  value={inputs[key] ?? ''}
                  required
                  onChange={(event) => set(key, event.currentTarget.value)}
                >
                  <option value="">Select a value</option>
                  <option value="true">True</option>
                  <option value="false">False</option>
                </select>
              ) : type === 'number' ? (
                <input
                  id={`db-param-${index}`}
                  autoComplete="off"
                  required
                  type="number"
                  step="any"
                  value={inputs[key] ?? ''}
                  onInput={(event) => set(key, event.currentTarget.value)}
                />
              ) : (
                <input
                  id={`db-param-${index}`}
                  autoComplete="off"
                  required
                  type="text"
                  maxLength={4096}
                  value={inputs[key] ?? ''}
                  onInput={(event) => set(key, event.currentTarget.value)}
                />
              )}
            </label>
          ))}
        </div>
      ) : (
        <p class="meta">This read takes no parameters.</p>
      )}
    </RunRead>
  );
}

function StandardQuery(props: ReadContext) {
  const { tool, details } = props;
  const names = namedObjects([tool]);
  const [object, setObject] = useState(names[0] ?? '');
  const [fields, setFields] = useState<string[]>([]);
  const [manual, setManual] = useState('');
  const [search, setSearch] = useState('');
  const [after, setAfter] = useState('');
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState('50');
  const current = details.objects?.find((item) => item.name === object);
  const filters = equalityFilters(filter);
  const aggregate = tool.name === 'db_aggregate';
  const metadata = tool.name === 'db_list_objects' || tool.name === 'db_describe';
  const selected = current
    ? fields
    : manual
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
  const args = metadata
    ? tool.name === 'db_list_objects'
      ? details.allTables
        ? { ...(search ? { search } : {}), ...(after ? { after } : {}) }
        : {}
      : object
        ? { object }
        : null
    : object && filters && selected.length && selected.length <= 32
      ? { object, ...(aggregate ? { groupBy: selected[0] } : { fields: selected }), filters, limit: +limit }
      : null;
  return (
    <RunRead {...props} args={args}>
      {names.length > 0 && (
        <ObjectPicker
          names={names}
          value={object}
          select={(value) => {
            setObject(value);
            setFields([]);
            setManual('');
            setFilter('');
          }}
        />
      )}
      {details.allTables && tool.name === 'db_list_objects' && (
        <div class="filters">
          <label class="field">
            Name contains
            <input value={search} maxLength={63} onInput={(event) => setSearch(event.currentTarget.value)} />
          </label>
          <label class="field">
            List names after
            <input value={after} maxLength={255} onInput={(event) => setAfter(event.currentTarget.value)} />
          </label>
        </div>
      )}
      {names.length === 0 && tool.name !== 'db_list_objects' && (
        <label class="field">
          Table name
          <input required value={object} maxLength={63} onInput={(event) => setObject(event.currentTarget.value)} />
        </label>
      )}
      {!metadata && (
        <>
          {current ? (
            aggregate ? (
              <label class="field">
                Group by
                <select required value={fields[0] ?? ''} onChange={(event) => setFields([event.currentTarget.value])}>
                  <option value="">Choose a field</option>
                  {Object.keys(current.fields)
                    .filter((name) => name !== 'count')
                    .map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <CheckFields
                label="Fields to return"
                fields={Object.keys(current.fields)}
                chosen={fields}
                onChange={setFields}
              />
            )
          ) : (
            <label class="field">
              {aggregate ? 'Group by' : 'Fields to return (comma separated)'}
              <input required value={manual} onInput={(event) => setManual(event.currentTarget.value)} />
            </label>
          )}
          <div class="filters">
            <label class="field">
              Equality filters (optional JSON)
              <input
                value={filter}
                aria-invalid={filters === null}
                placeholder='{"active":true}'
                onInput={(event) => setFilter(event.currentTarget.value)}
              />
            </label>
            <label class="field">
              Row limit
              <input
                type="number"
                required
                min="1"
                max="200"
                step="1"
                value={limit}
                onInput={(event) => setLimit(event.currentTarget.value)}
              />
            </label>
          </div>
          {current && (
            <p class="meta">
              Available filters ·{' '}
              {Object.entries(current.filters)
                .map(([key, type]) => `${key} (${type})`)
                .join(', ') || 'None'}
            </p>
          )}
          {!filters && <p class="notice notice-warn">Use a JSON object with string, number or boolean values only.</p>}
        </>
      )}
    </RunRead>
  );
}

/** What "Try" opens: a request to give the agent, or running the tool here with an access token. */
export function TryTool(props: DatabaseContext & { toolName: string | null }) {
  const { connection, tools, toolName } = props;
  const tool =
    toolName !== null
      ? tools.find((item) => item.name === toolName)
      : (tools.find((item) => canRun(item) && !item.name.startsWith('db_')) ?? tools.find(canRun) ?? tools[0]);
  useEffect(() => {
    document.getElementById('db-try')?.scrollIntoView({ block: 'nearest' });
  }, [toolName]);
  const ready = tool && connection.enabled && canRun(tool) ? tool : null;
  return (
    <Panel
      title={tool ? `Try ${tool.name}` : 'Try a query'}
      id="db-try"
      actions={<a href={databaseLink(connection.id, 'tools')}>Close</a>}
    >
      {ready ? (
        <>
          <p>Ask the AI app you connected to AgentKit:</p>
          <CopyPrompt
            key={ready.name}
            text={`Use AgentKit to run ${ready.name} on my ${connection.name} database and show me the result.`}
          />
          {ready.name !== 'db_query' && (
            <details class="db-run-here">
              <summary>Or run it here with an access token</summary>
              <RunHere {...props} tool={ready} />
            </details>
          )}
        </>
      ) : (
        <p class="notice notice-warn">
          {connection.enabled ? 'Review this tool and turn it on first.' : 'Enable this connection first.'}{' '}
          <a href={databaseLink(connection.id, 'tools', tool?.name)}>Show the tool</a>
        </p>
      )}
    </Panel>
  );
}

function RunHere(props: ReadContext) {
  const { connection, tools, tool } = props;
  return (
    <>
      <p>This runs with the same permissions, limits and approvals as your agent.</p>
      <label class="field">
        Database tool
        <select
          value={tool.name}
          onChange={(event) => navigate(databaseLink(connection.id, 'playground', event.currentTarget.value))}
        >
          {tools.map((item) => (
            <option key={item.name} value={item.name}>
              {item.name}
              {canRun(item) ? '' : ' · unavailable'}
            </option>
          ))}
        </select>
      </label>
      {tool.name.startsWith('db_') ? (
        <StandardQuery key={tool.fingerprint} {...props} />
      ) : (
        <SavedQuery key={tool.fingerprint} {...props} />
      )}
    </>
  );
}
