import type { ImportApplyResult, ImportItem, ImportPreview } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { ChangeOutcome, DataTable, type InputEvent, Status } from '../components.js';
import type { Tone } from '../format.js';
import { href, segment } from '../router.js';
import { useChange, useConsole } from '../state.js';

const actionTone = (action: ImportItem['action']): Tone =>
  action === 'create' ? 'ok' : action === 'skip' ? 'unknown' : 'error';

/** The `only` list of an apply: omitted when every creatable entry is selected. */
export function importOnly(items: readonly ImportItem[], selected: ReadonlySet<string>): string[] | undefined {
  const creatable = items.filter((item) => item.action === 'create').map((item) => item.source);
  const chosen = creatable.filter((source) => selected.has(source));
  return chosen.length === creatable.length ? undefined : chosen;
}

function ImportItems({
  items,
  selected,
  onToggle,
}: {
  items: readonly ImportItem[];
  selected?: ReadonlySet<string>;
  onToggle?: (source: string, on: boolean) => void;
}) {
  return (
    <DataTable
      caption="Servers in the configuration"
      rows={items}
      rowKey={(item) => item.source}
      empty="The configuration lists no server."
      columns={[
        ...(selected && onToggle
          ? [
              {
                header: 'Import',
                render: (item: ImportItem) =>
                  item.action === 'create' ? (
                    <input
                      type="checkbox"
                      aria-label={`Import ${item.source}`}
                      checked={selected.has(item.source)}
                      onChange={(event: InputEvent) =>
                        onToggle(item.source, (event.currentTarget as HTMLInputElement).checked)
                      }
                    />
                  ) : null,
              },
            ]
          : []),
        { header: 'Entry', render: (item) => <code>{item.source}</code> },
        {
          header: 'Result',
          render: (item) => (
            <>
              <Status tone={actionTone(item.action)}>{item.action}</Status>
              {item.message ? <div class="meta">{item.message}</div> : null}
            </>
          ),
        },
        {
          header: 'Server',
          render: (item) =>
            item.id ? (
              <a href={href(`/connections/${segment(item.id)}`)}>{item.name}</a>
            ) : (
              (item.name ?? <span class="meta">none</span>)
            ),
        },
        { header: 'URL', render: (item) => (item.url ? <code>{item.url}</code> : <span class="meta">none</span>) },
        {
          header: 'Credential',
          render: (item) =>
            item.credential ? (
              <>
                {item.credential.type}
                {item.credential.headerNames.length > 0 ? (
                  <div class="meta">headers {item.credential.headerNames.join(', ')} (values hidden)</div>
                ) : null}
              </>
            ) : (
              <span class="meta">none</span>
            ),
        },
        {
          header: 'Notes',
          render: (item) =>
            item.warnings.length > 0 ? item.warnings.map((warning) => <div key={warning}>{warning}</div>) : null,
        },
      ]}
    />
  );
}

/** The secondary path: many servers at once from an MCP client’s configuration. Closed until asked for. */
export function ImportConfig({ open }: { open: boolean }) {
  const { client } = useConsole();
  const [config, setConfig] = useState('');
  const [preview, setPreview] = useState<{ text: string; data: ImportPreview } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const previewing = useChange<ImportPreview>();
  const applying = useChange<ImportApplyResult>();

  const runPreview = async () => {
    const text = config;
    const result = await previewing.run('Preview import', () =>
      client.post('POST /connections/import/preview', {}, { config: text }),
    );
    if (result?.ok) {
      setPreview({ text, data: result.data });
      setSelected(new Set(result.data.items.filter((item) => item.action === 'create').map((item) => item.source)));
      applying.clear();
    } else setPreview(null);
  };

  const apply = async () => {
    if (!preview) return;
    const only = importOnly(preview.data.items, selected);
    const body = { config: preview.text, ...(only ? { only } : {}) };
    // The pasted configuration may carry header secrets; it leaves the page with this request.
    setConfig('');
    setPreview(null);
    previewing.clear();
    await applying.run('Import connections', () => client.post('POST /connections/import/apply', {}, body));
  };

  const current = preview && preview.text === config ? preview : null;
  const chosen = current
    ? current.data.items.filter((item) => item.action === 'create' && selected.has(item.source))
    : [];

  return (
    <details class="panel import-panel" id="import-config" open={open}>
      <summary>Or paste the configuration of an AI app you already use</summary>
      <p class="meta">
        Paste the <code>mcpServers</code> (or VS Code <code>servers</code>) JSON of an MCP client. Only remote
        Streamable HTTP servers can be imported; local commands are refused, because the gateway never runs commands.
        Header values are sealed on the gateway and never shown again; the preview names headers only. The box is
        cleared once you import.
      </p>
      <label class="field" for="import-json">
        Configuration JSON
      </label>
      <textarea
        id="import-json"
        rows={8}
        spellcheck={false}
        autocomplete="off"
        value={config}
        maxLength={60_000}
        onInput={(event) => setConfig((event.currentTarget as HTMLTextAreaElement).value)}
      />
      <div class="filters">
        <button type="button" onClick={runPreview} disabled={config.trim() === '' || previewing.busy !== null}>
          {previewing.busy ? 'Previewing…' : 'Preview'}
        </button>
      </div>
      {previewing.last && !previewing.last.result.ok ? (
        <ChangeOutcome label={previewing.last.label} result={previewing.last.result} success={() => null} />
      ) : null}
      {preview && !current ? (
        <p class="meta" role="status">
          The configuration changed since the preview; preview it again.
        </p>
      ) : null}
      {current ? (
        <>
          <p class="meta">
            {current.data.summary.create} to create, {current.data.summary.skip} skipped, {current.data.summary.refuse}{' '}
            refused. The gateway checks everything again when you import.
          </p>
          <ImportItems
            items={current.data.items}
            selected={selected}
            onToggle={(source, on) => {
              const next = new Set(selected);
              if (on) next.add(source);
              else next.delete(source);
              setSelected(next);
            }}
          />
          <button
            type="button"
            class="primary"
            onClick={apply}
            disabled={chosen.length === 0 || applying.busy !== null}
          >
            Import {chosen.length} server{chosen.length === 1 ? '' : 's'}
          </button>
        </>
      ) : null}
      {applying.last ? (
        <ChangeOutcome
          label={applying.last.label}
          result={applying.last.result}
          success={(data) => (
            <>
              <p>
                {data.summary.create} added, {data.summary.skip} skipped, {data.summary.refuse} refused. Open each new
                server to test it and see its tools.
              </p>
              <ImportItems items={data.items} />
            </>
          )}
        />
      ) : null}
      {applying.last && !applying.last.result.ok && applying.last.result.code === 'import_failed' ? (
        <p class="meta">
          Some servers may exist: <a href={href('/connections')}>check your servers</a> before importing again.
        </p>
      ) : null}
    </details>
  );
}
