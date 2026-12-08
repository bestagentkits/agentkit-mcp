import type { CatalogItemEnvelope, CatalogItemView } from '@agentkit-mcp/core/console-api';
import { ChangeOutcome, DataTable, Panel, Resource, Status, useNow } from '../components.js';
import type { Tone } from '../format.js';
import { useChange, useConsole, useResource } from '../state.js';

const itemTone = (item: CatalogItemView): Tone =>
  item.state === 'quarantined' ? 'warn' : item.state === 'stale' ? 'unknown' : 'ok';

/** Whether an item waits for a person to approve its current definition. */
export const needsReview = (item: Pick<CatalogItemView, 'approved' | 'state'>) =>
  !item.approved && item.state !== 'stale';

/**
 * The resources, resource templates and prompts one connection lists, in every state, with the
 * approval that clears a new or changed item. An approval names the fingerprint shown here, so a
 * definition that changed meanwhile is refused (`409 fingerprint_mismatch`) instead of approved.
 */
export function CatalogItemsPanel({ connectionId }: { connectionId: string }) {
  const { client } = useConsole();
  const now = useNow();
  const resources = useResource(() => client.get('GET /resources', {}, { connectionId, limit: 100 }), [connectionId]);
  const prompts = useResource(() => client.get('GET /prompts', {}, { connectionId, limit: 100 }), [connectionId]);
  const change = useChange<CatalogItemEnvelope>();

  const approve = async (item: CatalogItemView) => {
    const result = await change.run(`Approve ${item.key}`, () =>
      item.kind === 'prompt'
        ? client.post('POST /prompts/approve', {}, { connectionId, name: item.key, fingerprint: item.fingerprint })
        : client.post(
            'POST /resources/approve',
            {},
            { connectionId, kind: item.kind, key: item.key, fingerprint: item.fingerprint },
          ),
    );
    if (result) (item.kind === 'prompt' ? prompts : resources).reload();
  };

  const table = (rows: readonly CatalogItemView[], caption: string, more: boolean) => (
    <>
      <DataTable
        caption={caption}
        rows={rows}
        rowKey={(item) => `${item.kind}:${item.key}`}
        empty="None listed."
        columns={[
          { header: 'Kind', render: (item) => item.kind.replace('_', ' ') },
          { header: 'Key', render: (item) => <code>{item.key}</code> },
          {
            header: 'State',
            render: (item) => (
              <>
                <Status tone={itemTone(item)}>{item.state}</Status>
                {item.hold ? (
                  <div class="meta">held with its connection: approve to release</div>
                ) : needsReview(item) ? (
                  <div class="meta">waiting for approval</div>
                ) : null}
              </>
            ),
          },
          {
            header: 'Fingerprint',
            render: (item) => <code title={item.fingerprint}>{item.fingerprint.slice(0, 16)}…</code>,
          },
          {
            header: 'Definition',
            render: (item) => (
              <details>
                <summary>Show</summary>
                <pre>{JSON.stringify(item.definition, null, 2)}</pre>
              </details>
            ),
          },
          {
            header: 'Action',
            render: (item) =>
              needsReview(item) ? (
                <button type="button" onClick={() => approve(item)} disabled={change.busy !== null}>
                  Approve this definition
                </button>
              ) : null,
          },
        ]}
      />
      {more ? <p class="meta">Only the first 100 are shown.</p> : null}
    </>
  );

  return (
    <Panel title="Resources and prompts" id="catalog-items">
      <p class="meta">
        New or changed items are held back from agents until you approve the exact definition shown. Review the
        definition before approving; it is upstream text.
      </p>
      <Resource state={resources} now={now} label="resources">
        {(data) => table(data.items, 'Resources and resource templates', data.nextOffset !== null)}
      </Resource>
      <Resource state={prompts} now={now} label="prompts">
        {(data) => table(data.items, 'Prompts', data.nextOffset !== null)}
      </Resource>
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(data) => (
            <>
              <Status tone="ok">approved</Status> <code>{data.item.key}</code> is served with this definition.
            </>
          )}
        />
      ) : null}
    </Panel>
  );
}
