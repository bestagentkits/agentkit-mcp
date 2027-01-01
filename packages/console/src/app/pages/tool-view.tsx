import type { ProfileView, ToolDetail } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { KeyValues, Status, Time } from '../components.js';
import { policiesFor, ruleOutcome, toolInScope, toolRef } from '../exposure.js';
import { OutcomeLine, type OwnerPolicies, PolicyTable } from './exposure.js';
import { changeSummary, holdReason, toolNeedsReview, viewSummary } from './tool-state.js';

export function ToolState({ tool }: { tool: ToolDetail }) {
  if (!tool.enabled) return <Status tone="unknown">disabled</Status>;
  if (tool.state === 'quarantined') return <Status tone="warn">quarantined</Status>;
  if (tool.state === 'stale') return <Status tone="unknown">stale</Status>;
  return <Status tone="ok">{tool.state}</Status>;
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

export function ToolView({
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
          // An upstream MCP Apps view the fingerprint covers; served only to the hosts the operator allows (ADR 0026).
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
                ? 'This tool is quarantined with its server, so agents can neither find nor call it until a person approves its current definition. '
                : tool.viewLinkChanged
                  ? tool.view?.resourceUri
                    ? 'Only the MCP Apps view link changed: MCP Apps views are on for this server, so the link joined the fingerprint and agents cannot call the tool until a person approves it once. The rest of the definition is the one you approved. '
                    : 'Only the MCP Apps visibility changed: MCP Apps views are on for this server, so this model-only tool (it links no view) has its visibility in the fingerprint, and agents cannot call it until a person approves it once. The rest of the definition is the one you approved. '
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
