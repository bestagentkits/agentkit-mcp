import type { PermissionTightenEnvelope, ToolDetail } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import { ChangeOutcome, Locked, Panel, Resource, Status, useNow } from '../components.js';
import { toolRef } from '../exposure.js';
import { holds } from '../format.js';
import { takeAdded } from '../just-added.js';
import { safeExternalUrl } from '../links.js';
import { linkTo, useReveal } from '../reveal.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { CatalogItemsPanel } from './catalog-items.js';
import { ConnectionAccess } from './connection-access.js';
import { ConnectionAside } from './connection-aside.js';
import { connectionMessage } from './connection-messages.js';
import { rulesSentence, TightenedNote, ToolList } from './connection-tools.js';
import { PAGE_SIZE, pageOffset } from './connections.js';
import { ConnectionExposure, pinTool, usePolicies, useProfiles } from './exposure.js';
import { JustAdded } from './just-added.js';
import { OAuthPanel } from './oauth.js';
import { ServerAdvanced } from './server-advanced.js';
import { viewLinkHolds } from './tool-state.js';
import { ToolView } from './tool-view.js';

export { changeSummary, holdReason, pinState, toolNeedsReview, viewLinkHolds, viewSummary } from './tool-state.js';

const MANAGE = 'mcp:manage';

/** Only a tighten answers with the owner's permissions; the other tool changes answer with the tool. */
const isTightening = (answer: unknown): answer is PermissionTightenEnvelope =>
  typeof answer === 'object' && answer !== null && 'permissions' in answer;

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
  const permissions = useResource(manage ? () => client.get('GET /permissions', {}) : null, [manage, id]);
  const actions = useChange<unknown>();
  const toolChange = useChange<unknown>();
  // Where the sign-in panel sits is decided when the server is first read, so it never jumps mid-flow.
  const [signInFirst, setSignInFirst] = useState<boolean | null>(null);
  const [added] = useState(() => takeAdded(id));
  const toolLink = (name?: string) =>
    href(`/connections/${segment(id)}`, { tool: name, toolsOffset: toolsOffset ? String(toolsOffset) : undefined });
  // The tool's detail opens above the list it was picked from, once its page of tools is loaded.
  const shown = tools.result?.ok ? tools.result.data.items.find((row) => row.name === selectedTool)?.name : undefined;
  useReveal(
    shown,
    () => document.getElementById('tool-title'),
    (name) => linkTo(toolLink(name)),
  );

  if (!manage) {
    return (
      <>
        <h1>Server</h1>
        <Locked scope={MANAGE} what="Server details" />
      </>
    );
  }

  const data = connection.result?.ok ? connection.result.data : connection.last?.data;
  const item = data?.connection;
  if (item && signInFirst === null) setSignInFirst(item.status === 'auth_required');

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

  const setToolEnabled = (row: ToolDetail, enabled: boolean) =>
    runTool(`${enabled ? 'Enable' : 'Disable'} ${row.name}`, () =>
      client.patch('PATCH /connections/{id}/tools/{name}', { id, name: row.name }, { enabled }),
    );
  const setPinned = (row: ToolDetail, pin: boolean) =>
    runTool(`${pin ? 'Pin' : 'Unpin'} ${row.name}`, () => pinTool(client, toolRef(id, row.name), pin), true);
  const tighten = async (row: ToolDetail, mode: 'ask' | 'deny') => {
    await runTool(`${mode === 'ask' ? 'Always ask' : 'Block'}: ${row.name}`, () =>
      client.post('POST /permissions/tighten', {}, { connectionId: id, tool: row.name, mode }),
    );
    policies.reload();
    permissions.reload();
  };
  const quarantineTool = (row: ToolDetail) =>
    runTool(`Quarantine ${row.name}`, () =>
      client.patch('PATCH /connections/{id}/tools/{name}', { id, name: row.name }, { quarantine: true }),
    );
  const approve = (row: ToolDetail, fingerprint = row.fingerprint) =>
    runTool(`Approve ${row.name}`, () =>
      client.patch('PATCH /connections/{id}/tools/{name}', { id, name: row.name }, { approve: true, fingerprint }),
    );

  const busy = actions.busy !== null;
  const count = tools.result?.ok
    ? `${toolsOffset + toolRows.length}${tools.result.data.nextOffset !== null ? '+' : ''}`
    : null;
  const paged = toolsOffset > 0 || (tools.result?.ok === true && tools.result.data.nextOffset !== null);
  const sentence =
    item && !item.enabled
      ? 'This server is off, so agents cannot use it.'
      : rulesSentence(toolRows, ownerPolicies, paged);
  const settings = safeExternalUrl(permissions.result?.ok ? permissions.result.data.settingsUrl : null);
  // Signing in is offered where the server asked for it or already uses it; elsewhere it is advanced.
  const signInRelevant = item !== undefined && (item.status === 'auth_required' || item.authType === 'oauth');
  const access =
    item && item.kind !== 'database' ? (
      <OAuthPanel key={`oauth-${id}`} connection={item} onChanged={reloadAccess} />
    ) : null;

  return (
    <>
      <div class="panel-head">
        <p class="crumbs">
          <a href={href('/connections')}>Servers</a>
          <span aria-hidden="true">›</span>
        </p>
        <h1>{item?.name ?? 'Server'}</h1>
        {item ? (
          <>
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
              disabled={busy || !item.enabled}
              aria-busy={actions.busy === 'Refresh catalog'}
              title={item.enabled ? undefined : 'Enable the server before refreshing its catalog'}
            >
              {actions.busy === 'Refresh catalog' ? 'Refreshing…' : 'Refresh catalog'}
            </button>
          </>
        ) : null}
      </div>
      <Resource state={connection} now={now} label="the connection">
        {() => null}
      </Resource>
      {item ? (
        <div class="with-aside server-detail">
          <div class="server-main">
            <div class="server-hero">
              <span class="row-icon server-tile" aria-hidden="true">
                {item.name.charAt(0).toUpperCase()}
              </span>
              <div>
                <p class="server-name">{item.name}</p>
                <p class="meta">{count ? `${count} tools` : ''}</p>
              </div>
            </div>
            {added ? <JustAdded result={added} /> : null}
            {sentence ? (
              <p class="permission-sentence">
                {sentence}{' '}
                {settings ? (
                  <a href={settings} target="_blank" rel="noopener noreferrer">
                    Change on your account page
                  </a>
                ) : (
                  <a href={href('/settings/permission')}>Permission mode</a>
                )}
              </p>
            ) : null}
            {actions.last ? (
              <ChangeOutcome
                label={actions.last.label}
                result={actions.last.result}
                success={(answer) => connectionMessage(actions.last?.label ?? '', answer)}
              />
            ) : null}
            {toolChange.last ? (
              <ChangeOutcome
                label={toolChange.last.label}
                result={toolChange.last.result}
                success={(answer) =>
                  isTightening(answer) ? (
                    <TightenedNote label={toolChange.last?.label ?? ''} data={answer} />
                  ) : (
                    <>
                      <Status tone="ok">done</Status> {toolChange.last?.label}.
                    </>
                  )
                }
              />
            ) : null}
            {signInRelevant && signInFirst ? access : null}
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
            <Resource state={tools} now={now} label="tools">
              {(list) => (
                <>
                  {viewLinkHolds(list.items).length > 0 ? (
                    <section class="notice notice-warn" aria-label="Tools waiting because of their MCP Apps view">
                      <p>
                        {viewLinkHolds(list.items).length} of these tools ({viewLinkHolds(list.items).join(', ')}) wait
                        for approval only because their MCP Apps view link or model-only visibility joined their
                        fingerprint when MCP Apps views were turned on. Nothing else in their definitions changed since
                        you approved them. Review each one and approve it once to let agents call it again.
                      </p>
                    </section>
                  ) : null}
                  {list.items.length === 0 ? (
                    <p class="empty-state">No tool is catalogued; refresh the catalog.</p>
                  ) : (
                    <ToolList
                      rows={list.items}
                      policies={ownerPolicies}
                      profile={effective}
                      overrides={permissions.result?.ok ? permissions.result.data.overrides : undefined}
                      link={toolLink}
                      busy={toolChange.busy !== null}
                      onEnable={setToolEnabled}
                      onPin={setPinned}
                      onTighten={tighten}
                    />
                  )}
                  <nav aria-label="Tool pages" class="pager">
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
                    {list.nextOffset !== null ? (
                      <a
                        class="button"
                        href={href(`/connections/${segment(id)}`, { toolsOffset: String(list.nextOffset) })}
                      >
                        Next tools
                      </a>
                    ) : null}
                  </nav>
                </>
              )}
            </Resource>
            {signInRelevant && !signInFirst ? access : null}
            <ConnectionAccess key={id} connection={item} onChanged={reloadAccess} />
            <CatalogItemsPanel connectionId={id} />
            <ServerAdvanced
              connection={item}
              now={now}
              busy={busy}
              onViews={(on) =>
                runAction(
                  on ? 'Turn MCP Apps views on' : 'Turn MCP Apps views off',
                  () => client.patch('PATCH /connections/{id}', { id }, { appsFederation: on }),
                  true,
                )
              }
            >
              <ConnectionExposure
                connectionId={id}
                profiles={profiles}
                policies={policies}
                settingsUrl={settings}
                busy={actions.busy !== null}
                onTighten={async (mode) => {
                  await runAction(`${mode === 'ask' ? 'Always ask' : 'Block'}: every tool`, () =>
                    client.post('POST /permissions/tighten', {}, { connectionId: id, mode }),
                  );
                  policies.reload();
                  permissions.reload();
                }}
              />
              {signInRelevant ? null : access}
            </ServerAdvanced>
          </div>
          <ConnectionAside
            connection={item}
            health={health}
            now={now}
            busy={busy}
            quarantining={actions.busy === 'Quarantine connection'}
            onEnable={(enabled) =>
              runAction(enabled ? 'Enable connection' : 'Disable connection', () =>
                client.patch('PATCH /connections/{id}', { id }, { enabled }),
              )
            }
            onQuarantine={() =>
              runAction('Quarantine connection', () => client.post('POST /connections/{id}/quarantine', { id }), true)
            }
          />
        </div>
      ) : null}
    </>
  );
}
