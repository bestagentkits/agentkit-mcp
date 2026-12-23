import type { PolicyView, ProfileView, ToolDetail } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import type { ApiResult } from '../api.js';
import { ChangeOutcome, DataTable, KeyValues, Locked, Panel, Resource, Status, Time, useNow } from '../components.js';
import { policiesFor, ruleOutcome, toolInScope, toolRef } from '../exposure.js';
import { connectionTone, holds } from '../format.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { CatalogItemsPanel } from './catalog-items.js';
import { ConnectionAccess } from './connection-access.js';
import { PAGE_SIZE, pageOffset } from './connections.js';
import {
  ConnectionExposure,
  OutcomeLine,
  type OwnerPolicies,
  PolicyTable,
  pinTool,
  usePolicies,
  useProfiles,
} from './exposure.js';
import { OAuthPanel } from './oauth.js';

const MANAGE = 'mcp:manage';

/** Whether a tool's current definition still waits for a person's approval. */
export const toolNeedsReview = (tool: Pick<ToolDetail, 'approvedFingerprint' | 'fingerprint' | 'state'>) =>
  tool.state !== 'stale' && tool.approvedFingerprint !== tool.fingerprint;

/** What a pin button can do for a tool, given the effective profile. */
export function pinState(profile: ProfileView | undefined, ref: string): { pinned: boolean; blocked: string | null } {
  if (!profile) return { pinned: false, blocked: 'The exposure profile could not be read' };
  const pinned = profile.pinned.includes(ref);
  if (pinned) return { pinned, blocked: null };
  if (profile.pinned.length >= profile.hybridLimit) {
    return { pinned, blocked: `The hybrid limit (${profile.hybridLimit}) is reached; unpin a tool or raise the limit` };
  }
  return { pinned, blocked: null };
}

/**
 * Why a tool is held back, in words: a manager's quarantine of the tool or its connection, the MCP
 * Apps metadata the catalog now keeps (a view link, or the visibility alone of a model-only tool that
 * links no view), with nothing else changed, or a definition change.
 */
export function holdReason(
  tool: Pick<ToolDetail, 'hold' | 'approvedFingerprint'> & Partial<Pick<ToolDetail, 'viewLinkChanged' | 'view'>>,
): string {
  if (tool.hold === 'tool') return 'quarantined by a manager';
  if (tool.hold === 'connection') return 'quarantined with its connection';
  if (tool.viewLinkChanged) {
    return tool.view?.resourceUri
      ? 'MCP Apps view link added since approval'
      : 'MCP Apps model-only visibility added since approval';
  }
  return tool.approvedFingerprint ? 'changed since approval' : 'definition not approved';
}

const CHANGES: Record<NonNullable<ToolDetail['changeReasons']>[number], string> = {
  input_changed: 'calls that worked before may be refused',
  output_changed: 'results may have another shape',
  hints_riskier: 'the server now declares it riskier',
  view_changed: 'its MCP Apps view changed',
};

/** What the gateway found when it compared a changed definition with the approved one. */
export function changeSummary(tool: Pick<ToolDetail, 'changeReasons'>): string {
  if (!tool.changeReasons) return '';
  if (tool.changeReasons.length === 0) {
    return 'By its schemas the change is compatible: calls that worked before still fit. In Automatic mode the tool would have kept running. ';
  }
  return `What changed: ${tool.changeReasons.map((reason) => CHANGES[reason]).join('; ')}. `;
}

/** Names of the listed tools that wait for approval only because the catalog now keeps their view link. */
export function viewLinkHolds(tools: ReadonlyArray<Pick<ToolDetail, 'name' | 'state' | 'viewLinkChanged'>>): string[] {
  return tools.filter((tool) => tool.state === 'quarantined' && tool.viewLinkChanged).map((tool) => tool.name);
}

/** How a tool's catalogued MCP Apps metadata reads: its upstream view URI, or a model-only visibility alone. */
export function viewSummary(view: ToolDetail['view']): string | null {
  if (!view) return null;
  const visibility = view.visibility ? `visibility ${view.visibility.join(', ')}` : null;
  if (!view.resourceUri) return visibility ? `no view, ${visibility}` : null;
  return visibility ? `${view.resourceUri} (${visibility})` : view.resourceUri;
}

function ToolState({ tool }: { tool: ToolDetail }) {
  if (!tool.enabled) return <Status tone="unknown">disabled</Status>;
  if (tool.state === 'quarantined') return <Status tone="warn">quarantined</Status>;
  if (tool.state === 'stale') return <Status tone="unknown">stale</Status>;
  return <Status tone="ok">{tool.state}</Status>;
}

/** A change's success line for the connection actions. */
function connectionMessage(label: string, data: unknown): ComponentChildren {
  const body = data as {
    ok?: boolean;
    error?: string;
    message?: string;
    catalog?: Record<string, number>;
    connection?: { enabled?: boolean };
  };
  if (label === 'Test connection') {
    return body.ok ? (
      <>
        <Status tone="ok">test passed</Status> The upstream answered.
      </>
    ) : (
      <>
        <Status tone="error">test failed</Status> {body.error ?? 'unknown'}: {body.message ?? 'no detail'}
      </>
    );
  }
  if (label === 'Quarantine connection') {
    const held = (data as { held?: { tools?: number; items?: number } }).held ?? {};
    return (
      <>
        <Status tone="warn">quarantined</Status> {held.tools ?? 0} tools and {held.items ?? 0} resources or prompts are
        now held; auto-approval of new content is off. Approve each reviewed definition to release it.
      </>
    );
  }
  if (label === 'Turn MCP Apps views on' || label === 'Turn MCP Apps views off') {
    const on = label.endsWith('on');
    const catalog = body.catalog;
    return (
      <>
        <Status tone="ok">{on ? 'views on' : 'views off'}</Status>{' '}
        {catalog
          ? `${catalog.quarantined ?? 0} tools now wait for approval because their MCP Apps view link ${on ? 'joined' : 'left'} their fingerprint; review and approve them below.`
          : body.error
            ? `The setting is saved, but the refresh failed (${body.error}); refresh the catalog to apply it.`
            : 'The setting is saved. It takes effect once the operator turns on MCP Apps federation for this instance.'}
      </>
    );
  }
  if (label === 'Refresh catalog') {
    const catalog = body.catalog ?? {};
    return (
      <>
        <Status tone="ok">catalog refreshed</Status> {catalog.total ?? 0} tools: {catalog.added ?? 0} added,{' '}
        {catalog.changed ?? 0} changed, {catalog.quarantined ?? 0} quarantined, {catalog.removed ?? 0} removed.
        {catalog.kept ? ` ${catalog.kept} changed compatibly and keep running as you approved them.` : null}
      </>
    );
  }
  return (
    <>
      <Status tone="ok">{body.connection?.enabled ? 'enabled' : 'disabled'}</Status>{' '}
      {body.connection?.enabled
        ? 'Agents can reach this connection again; test it to confirm it answers.'
        : 'Agents no longer see or call its tools. Nothing was deleted.'}
    </>
  );
}

export function ConnectionPage({ id, query }: { id: string; query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const toolsOffset = pageOffset(query, 'toolsOffset');
  const selectedTool = query.get('tool');
  const connection = useResource(manage ? () => client.get('GET /connections/{id}', { id }) : null, [manage, id]);
  const health = useResource(manage ? () => client.get('GET /connections/{id}/health', { id }) : null, [manage, id]);
  const tools = useResource(
    manage ? () => client.get('GET /connections/{id}/tools', { id }, { limit: PAGE_SIZE, offset: toolsOffset }) : null,
    [manage, id, toolsOffset],
  );
  const profiles = useProfiles(manage);
  const policies = usePolicies(manage);
  const actions = useChange<unknown>();
  const toolChange = useChange<unknown>();

  if (!manage) {
    return (
      <>
        <h1>Connection</h1>
        <Locked scope={MANAGE} what="Connection details" />
      </>
    );
  }

  const reloadConnection = () => {
    connection.reload();
    health.reload();
  };

  const reloadAccess = () => {
    reloadConnection();
    tools.reload();
  };

  // Each change is sent once; a lost answer is reported as unknown, never resent on its own.
  const runAction = async (label: string, send: () => Promise<ApiResult<unknown>>, reloadTools = false) => {
    const result = await actions.run(label, send);
    if (!result) return;
    reloadConnection();
    if (reloadTools) tools.reload();
  };

  const runTool = async (label: string, send: () => Promise<ApiResult<unknown>>, reloadProfiles = false) => {
    const result = await toolChange.run(label, send);
    if (!result) return;
    tools.reload();
    if (reloadProfiles) profiles.reload();
  };

  const effective = profiles.result?.ok ? profiles.result.data.effective : undefined;
  const ownerPolicies = policies.result?.ok ? policies.result.data : undefined;
  const toolRows = tools.result?.ok ? tools.result.data.items : [];
  const tool = selectedTool ? toolRows.find((row) => row.name === selectedTool) : undefined;
  const toolLink = (name?: string) =>
    href(`/connections/${segment(id)}`, { tool: name, toolsOffset: toolsOffset ? String(toolsOffset) : undefined });

  const setToolEnabled = (row: ToolDetail, enabled: boolean) =>
    runTool(`${enabled ? 'Enable' : 'Disable'} ${row.name}`, () =>
      client.patch('PATCH /connections/{id}/tools/{name}', { id, name: row.name }, { enabled }),
    );
  const setPinned = (row: ToolDetail, pin: boolean) =>
    runTool(`${pin ? 'Pin' : 'Unpin'} ${row.name}`, () => pinTool(client, toolRef(id, row.name), pin), true);
  const quarantineTool = (row: ToolDetail) =>
    runTool(`Quarantine ${row.name}`, () =>
      client.patch('PATCH /connections/{id}/tools/{name}', { id, name: row.name }, { quarantine: true }),
    );
  const approve = (row: ToolDetail, fingerprint = row.fingerprint) =>
    runTool(`Approve ${row.name}`, () =>
      client.patch('PATCH /connections/{id}/tools/{name}', { id, name: row.name }, { approve: true, fingerprint }),
    );

  const busy = actions.busy !== null;

  return (
    <>
      <p>
        <a href={href('/connections')}>← My Servers</a>
      </p>
      <Resource state={connection} now={now} label="the connection">
        {(data) => (
          <>
            <div class="panel-head">
              <h1>{data.connection.name}</h1>
              <button
                type="button"
                onClick={() => runAction('Test connection', () => client.post('POST /connections/{id}/test', { id }))}
                disabled={busy}
                aria-busy={actions.busy === 'Test connection'}
              >
                {actions.busy === 'Test connection' ? 'Testing…' : 'Test connection'}
              </button>
              <button
                type="button"
                onClick={() =>
                  runAction('Refresh catalog', () => client.post('POST /connections/{id}/refresh', { id }), true)
                }
                disabled={busy || !data.connection.enabled}
                aria-busy={actions.busy === 'Refresh catalog'}
                title={data.connection.enabled ? undefined : 'Enable the connection before refreshing its catalog'}
              >
                {actions.busy === 'Refresh catalog' ? 'Refreshing…' : 'Refresh catalog'}
              </button>
              <button
                type="button"
                onClick={() =>
                  runAction(data.connection.enabled ? 'Disable connection' : 'Enable connection', () =>
                    client.patch('PATCH /connections/{id}', { id }, { enabled: !data.connection.enabled }),
                  )
                }
                disabled={busy}
              >
                {data.connection.enabled ? 'Disable' : 'Enable'}
              </button>
            </div>
            {actions.last ? (
              <ChangeOutcome
                label={actions.last.label}
                result={actions.last.result}
                success={(answer) => connectionMessage(actions.last?.label ?? '', answer)}
              />
            ) : null}
            <Panel title="Connection" id="connection">
              <KeyValues
                items={[
                  [
                    'Status',
                    <Status tone={connectionTone(data.connection.status, data.connection.enabled)}>
                      {data.connection.enabled ? data.connection.status : 'disabled'}
                    </Status>,
                  ],
                  ['URL', <code>{data.connection.url}</code>],
                  ['Auth', data.connection.authType],
                  ['Protocol', data.connection.negotiatedVersion],
                  ['Trusts annotations', data.connection.trustAnnotations ? 'yes' : 'no'],
                  ['Auto-approves content', data.connection.autoApproveContent ? 'yes' : 'no'],
                  [
                    'MCP Apps views',
                    <>
                      {data.connection.appsFederation ? 'on' : 'off'}{' '}
                      <button
                        type="button"
                        onClick={() =>
                          runAction(
                            data.connection.appsFederation ? 'Turn MCP Apps views off' : 'Turn MCP Apps views on',
                            () =>
                              client.patch(
                                'PATCH /connections/{id}',
                                { id },
                                { appsFederation: !data.connection.appsFederation },
                              ),
                            true,
                          )
                        }
                        disabled={busy}
                        aria-pressed={data.connection.appsFederation}
                      >
                        {data.connection.appsFederation ? 'Turn off' : 'Turn on'}
                      </button>
                      <div class="meta">
                        Lets a qualified host show this server's MCP Apps views, only while the operator turned on
                        federation for the instance. Turning it on or off changes the fingerprint of each tool that
                        links a view or is model-only, so those tools wait for your approval once.
                      </div>
                    </>,
                  ],
                  ['Last error', data.connection.lastError],
                  ['Last refreshed', <Time value={data.connection.lastRefreshedAt} now={now} />],
                  ['Created', <Time value={data.connection.createdAt} now={now} />],
                ]}
              />
            </Panel>
            <OAuthPanel key={`oauth-${id}`} connection={data.connection} onChanged={reloadAccess} />
            <ConnectionAccess key={id} connection={data.connection} onChanged={reloadAccess} />
            <Panel title="Quarantine" id="quarantine">
              <p class="meta">
                Quarantining holds every tool, resource and prompt of this connection back from agents and turns off
                auto-approval of new content. While any of its tools stays held, tools the server lists for the first
                time are held too; once you released every held tool, or when the connection had no tools yet, new tools
                follow the instance's approval rule again. Nothing is deleted and the connection stays enabled. Approve
                each reviewed definition to release it; the gateway never releases a definition nobody reviewed. To stop
                a single tool, quarantine it from its detail.
              </p>
              <details>
                <summary>Quarantine this connection</summary>
                <button
                  type="button"
                  onClick={() =>
                    runAction(
                      'Quarantine connection',
                      () => client.post('POST /connections/{id}/quarantine', { id }),
                      true,
                    )
                  }
                  disabled={busy}
                  aria-busy={actions.busy === 'Quarantine connection'}
                >
                  {actions.busy === 'Quarantine connection' ? 'Quarantining…' : 'Quarantine connection'}
                </button>
              </details>
            </Panel>
          </>
        )}
      </Resource>
      <Panel title="Health" id="health">
        <Resource state={health} now={now} label="connection health">
          {(data) => (
            <KeyValues
              items={[
                ['Last success', <Time value={data.health.lastSuccessAt} now={now} />],
                ['Last error', <Time value={data.health.lastErrorAt} now={now} />],
                ['Error code', data.health.lastErrorCode],
                [
                  'OAuth grant',
                  data.health.auth.oauth ? (
                    <>
                      {data.health.auth.oauth.refreshable ? 'refreshable' : 'not refreshable'}, expires{' '}
                      <Time value={data.health.auth.oauth.expiresAt} now={now} />
                    </>
                  ) : data.health.auth.type === 'oauth' ? null : (
                    'not used'
                  ),
                ],
                ['Next step', data.health.hint ?? 'none needed'],
              ]}
            />
          )}
        </Resource>
      </Panel>
      <ConnectionExposure connectionId={id} profiles={profiles} policies={policies} />
      {toolChange.last ? (
        <ChangeOutcome
          label={toolChange.last.label}
          result={toolChange.last.result}
          success={() => (
            <>
              <Status tone="ok">done</Status> {toolChange.last?.label}.
            </>
          )}
        />
      ) : null}
      {tool ? (
        <Panel title={`Tool ${tool.name}`} id="tool" actions={<a href={toolLink()}>Close</a>}>
          <ToolView
            tool={tool}
            now={now}
            profile={effective}
            policies={ownerPolicies}
            busy={toolChange.busy !== null}
            onApprove={(fingerprint) => approve(tool, fingerprint)}
            onQuarantine={() => quarantineTool(tool)}
            onEnable={(enabled) => setToolEnabled(tool, enabled)}
          />
        </Panel>
      ) : null}
      <Panel title="Tools" id="tools">
        <Resource state={tools} now={now} label="tools">
          {(data) => (
            <>
              {viewLinkHolds(data.items).length > 0 ? (
                <section class="notice notice-warn" aria-label="Tools waiting because of their MCP Apps view">
                  <p>
                    {viewLinkHolds(data.items).length} of these tools ({viewLinkHolds(data.items).join(', ')}) wait for
                    approval only because their MCP Apps view link or model-only visibility joined their fingerprint
                    when MCP Apps views were turned on. Nothing else in their definitions changed since you approved
                    them. Review each one and approve it once to let agents call it again.
                  </p>
                </section>
              ) : null}
              <DataTable
                caption={`Catalogued tools, from ${toolsOffset + 1}`}
                rows={data.items}
                rowKey={(row) => row.name}
                empty="No tool is catalogued; refresh the catalog."
                columns={[
                  { header: 'Tool', render: (row) => <a href={toolLink(row.name)}>{row.title ?? row.name}</a> },
                  {
                    header: 'State',
                    render: (row) => (
                      <>
                        <ToolState tool={row} />
                        {toolNeedsReview(row) ? <div class="meta">{holdReason(row)}</div> : null}
                        {row.pendingUpdate ? <div class="meta">newer version available</div> : null}
                      </>
                    ),
                  },
                  { header: 'Risk', render: (row) => row.risk },
                  { header: 'Revision', numeric: true, render: (row) => String(row.revision) },
                  {
                    header: 'Actions',
                    render: (row) => {
                      const pin = pinState(effective, toolRef(id, row.name));
                      return (
                        <span class="actions">
                          {toolNeedsReview(row) ? <a href={toolLink(row.name)}>Review</a> : null}
                          <button
                            type="button"
                            onClick={() => setToolEnabled(row, !row.enabled)}
                            disabled={toolChange.busy !== null}
                            aria-label={`${row.enabled ? 'Disable' : 'Enable'} ${row.name}`}
                          >
                            {row.enabled ? 'Disable' : 'Enable'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setPinned(row, !pin.pinned)}
                            disabled={toolChange.busy !== null || pin.blocked !== null}
                            title={pin.blocked ?? undefined}
                            aria-label={`${pin.pinned ? 'Unpin' : 'Pin'} ${row.name}`}
                            aria-pressed={pin.pinned}
                          >
                            {pin.pinned ? 'Unpin' : 'Pin'}
                          </button>
                        </span>
                      );
                    },
                  },
                ]}
              />
              <nav aria-label="Tool pages" class="filters">
                {toolsOffset > 0 ? (
                  <a
                    class="button"
                    href={href(`/connections/${segment(id)}`, {
                      toolsOffset: String(Math.max(0, toolsOffset - PAGE_SIZE)),
                    })}
                  >
                    Previous tools
                  </a>
                ) : null}
                {data.nextOffset !== null ? (
                  <a
                    class="button"
                    href={href(`/connections/${segment(id)}`, { toolsOffset: String(data.nextOffset) })}
                  >
                    Next tools
                  </a>
                ) : null}
              </nav>
            </>
          )}
        </Resource>
      </Panel>
      <CatalogItemsPanel connectionId={id} />
    </>
  );
}

/** A compatible newer definition: nothing waits for it, so it is offered, not asked for. */
function PendingUpdate({
  update,
  now,
  busy,
  onApprove,
}: {
  update: NonNullable<ToolDetail['pendingUpdate']>;
  now: number;
  busy: boolean;
  onApprove: (fingerprint: string) => void;
}) {
  return (
    <section class="notice" aria-label="Newer version of this tool">
      <p>
        <strong>A newer version is available.</strong> The definition of this tool changed, and the calls your agents
        make still fit, so agents keep using the version you approved and never see the new one. Switch when you want
        its new wording or options. Seen <Time value={update.seenAt} now={now} />.
      </p>
      <details>
        <summary>See the newer version</summary>
        <KeyValues
          items={[
            ['Title', update.title],
            ['Description', update.description],
            ['Risk', update.risk],
            ['Fingerprint', <code>{update.fingerprint}</code>],
          ]}
        />
        <pre>
          {JSON.stringify(
            {
              inputSchema: update.inputSchema,
              ...(update.outputSchema ? { outputSchema: update.outputSchema } : {}),
              ...(update.annotations ? { annotations: update.annotations } : {}),
            },
            null,
            2,
          )}
        </pre>
      </details>
      <button type="button" onClick={() => onApprove(update.fingerprint)} disabled={busy}>
        Use the newer version
      </button>
    </section>
  );
}

function ToolView({
  tool,
  now,
  profile,
  policies,
  busy,
  onApprove,
  onQuarantine,
  onEnable,
}: {
  tool: ToolDetail;
  now: number;
  profile: ProfileView | undefined;
  policies: OwnerPolicies | undefined;
  busy: boolean;
  onApprove: (fingerprint: string) => void;
  onQuarantine: () => void;
  onEnable: (enabled: boolean) => void;
}) {
  const approved = tool.approvedFingerprint === tool.fingerprint;
  const rules = policies ? policiesFor(policies.items, tool.connectionId, tool.name) : undefined;
  const ref = toolRef(tool.connectionId, tool.name);
  return (
    <>
      <KeyValues
        items={[
          ['Name', <code>{tool.name}</code>],
          ['Description', tool.description],
          ['State', <ToolState tool={tool} />],
          ['Risk', tool.risk],
          ['Revision', String(tool.revision)],
          ['Fingerprint', <code>{tool.fingerprint}</code>],
          // An upstream MCP Apps view the fingerprint covers; served only to qualified hosts (ADR 0026).
          ...(tool.view
            ? [['MCP Apps view', <code>{viewSummary(tool.view)}</code>] as [string, ComponentChildren]]
            : []),
          [
            'Approved fingerprint',
            tool.hold ? (
              <Status tone="warn">{holdReason(tool)}</Status>
            ) : tool.approvedFingerprint ? (
              <>
                <code>{tool.approvedFingerprint}</code>{' '}
                {approved ? '(current)' : <Status tone="warn">changed since approval</Status>}
              </>
            ) : (
              'never approved'
            ),
          ],
          [
            'Exposure',
            profile
              ? toolInScope(profile, tool.connectionId, tool.name)
                ? profile.pinned.includes(ref)
                  ? 'in scope, pinned'
                  : 'in scope'
                : 'outside the profile in use'
              : null,
          ],
          ['Discovered', <Time value={tool.discoveredAt} now={now} />],
        ]}
      />
      {toolNeedsReview(tool) ? (
        <section class="notice notice-warn" aria-label="Review this definition">
          <p>
            {tool.hold === 'tool'
              ? 'A manager quarantined this tool, so agents can neither find nor call it until a person approves its current definition. '
              : tool.hold === 'connection'
                ? 'This tool is quarantined with its connection, so agents can neither find nor call it until a person approves its current definition. '
                : tool.viewLinkChanged
                  ? tool.view?.resourceUri
                    ? 'Only the MCP Apps view link changed: MCP Apps views are on for this connection, so the link joined the fingerprint and agents cannot call the tool until a person approves it once. The rest of the definition is the one you approved. '
                    : 'Only the MCP Apps visibility changed: MCP Apps views are on for this connection, so this model-only tool (it links no view) has its visibility in the fingerprint, and agents cannot call it until a person approves it once. The rest of the definition is the one you approved. '
                  : tool.approvedFingerprint
                    ? `The upstream changed this tool since it was approved, so agents cannot call it until a person approves the new definition. ${changeSummary(tool)}`
                    : 'This definition was never approved. '}
            Read the schema below. The gateway keeps only the current definition, so compare it with what you expect
            from this server.
          </p>
          <button type="button" class="primary" onClick={() => onApprove(tool.fingerprint)} disabled={busy}>
            Approve this definition
          </button>{' '}
          {tool.enabled ? (
            <button type="button" onClick={() => onEnable(false)} disabled={busy}>
              Keep it disabled
            </button>
          ) : null}
          <p class="meta">
            Approving names fingerprint <code>{tool.fingerprint.slice(0, 16)}…</code>; if the tool changes again first,
            the gateway refuses the approval.
          </p>
        </section>
      ) : tool.state === 'active' ? (
        <section class="notice" aria-label="Quarantine this tool">
          <p>
            Quarantining withdraws this tool’s approval: agents can neither find nor call it, through every refresh,
            until a person approves its current definition again.
          </p>
          <button type="button" onClick={onQuarantine} disabled={busy}>
            Quarantine this tool
          </button>
        </section>
      ) : null}
      {tool.pendingUpdate ? (
        <PendingUpdate update={tool.pendingUpdate} now={now} busy={busy} onApprove={onApprove} />
      ) : null}
      <h3>Policy preview</h3>
      {rules && policies ? (
        <>
          <OutcomeLine label="Discover" outcome={ruleOutcome(rules, 'discover', tool.risk, policies.automatic)} />
          <OutcomeLine label="Invoke" outcome={ruleOutcome(rules, 'invoke', tool.risk, policies.automatic)} />
          <PolicyTable rows={rules} caption="Your policies for this tool, most specific first" />
          <p class="meta">
            A preview of your own rules; the gateway also applies instance rules and decides every call.
          </p>
        </>
      ) : (
        <p class="meta">Your policies could not be read, so the preview is unknown.</p>
      )}
      <h3>Input schema</h3>
      <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
      {tool.outputSchema ? (
        <>
          <h3>Output schema</h3>
          <pre>{JSON.stringify(tool.outputSchema, null, 2)}</pre>
        </>
      ) : null}
      {tool.annotations ? (
        <>
          <h3>Annotations (as the upstream declares them)</h3>
          <pre>{JSON.stringify(tool.annotations, null, 2)}</pre>
        </>
      ) : null}
    </>
  );
}
