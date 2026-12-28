import type { ToolCatalogList } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { KeyValues, Panel, Resource, Time, useNow } from '../components.js';
import { MODE_LABELS, policiesFor, ruleOutcome, toolInScope, toolRef } from '../exposure.js';
import { holds } from '../format.js';
import { href, segment } from '../router.js';
import { useConsole } from '../state.js';
import { holdReason, viewSummary } from './connection-detail.js';
import { PAGE_SIZE } from './connections.js';
import { OutcomeLine, PolicyTable, type usePolicies, type useProfiles } from './exposure.js';

type Tool = ToolCatalogList['items'][number];

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Only synthesize placeholders. Never copy upstream examples, defaults or other supplied values. */
export function exampleArguments(schema: Record<string, unknown>) {
  let remaining = 32;
  function sample(field: Record<string, unknown>, depth: number): unknown {
    switch (field.type) {
      case 'integer':
      case 'number':
        return 0;
      case 'boolean':
        return false;
      case 'array':
        return [];
      case 'null':
        return null;
      case 'object':
        return depth < 3 ? fields(field, depth + 1) : {};
      default:
        return '<value>';
    }
  }
  function fields(field: Record<string, unknown>, depth: number) {
    const result: Record<string, unknown> = Object.create(null);
    const properties = object(field.properties);
    const required = new Set(Array.isArray(field.required) ? field.required : []);
    const keys = Object.keys(properties).sort((a, b) => Number(required.has(b)) - Number(required.has(a)));
    for (const key of keys) {
      if (remaining === 0) break;
      remaining--;
      result[key] = sample(object(properties[key]), depth);
    }
    return result;
  }
  return JSON.stringify(fields(schema, 0), null, 2);
}

export function managementLink(tool: Pick<Tool, 'connectionIndex' | 'connectionId' | 'name'>) {
  const offset = Math.floor(tool.connectionIndex / PAGE_SIZE) * PAGE_SIZE;
  return href(`/connections/${segment(tool.connectionId)}`, {
    tool: tool.name,
    toolsOffset: offset ? String(offset) : undefined,
  });
}

export function ToolInspector({
  tool,
  close,
  profiles,
  policies,
}: {
  tool: Tool;
  close: string;
  profiles: ReturnType<typeof useProfiles>;
  policies: ReturnType<typeof usePolicies>;
}) {
  const { session } = useConsole();
  const now = useNow();
  const [feedback, setFeedback] = useState('');
  const example = exampleArguments(tool.inputSchema);
  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback(label + ' copied.');
    } catch {
      setFeedback('Clipboard unavailable. Select and copy the text manually.');
    }
  };
  const { connectionId, name } = tool;
  const blocked =
    !tool.connectionEnabled ||
    !tool.enabled ||
    tool.state !== 'active' ||
    tool.approvedFingerprint !== tool.fingerprint;
  return (
    <Panel title={name} id="tool-inspector" actions={<a href={close}>Close details</a>}>
      <p>{tool.description ?? 'No upstream description.'}</p>
      <KeyValues
        items={[
          ['Server', <a href={managementLink(tool)}>{tool.connection}</a>],
          ['Status', blocked ? 'Unavailable for calls' : 'Active · subject to policy'],
          ['Risk', tool.risk === 'read' ? 'Read (unverified upstream hint)' : tool.risk],
          ['Definition', tool.approvedFingerprint === tool.fingerprint ? 'Approved' : holdReason(tool)],
          ['Fingerprint', <code>{tool.fingerprint}</code>],
          ['Last seen', <Time value={tool.discoveredAt} now={now} />],
          ['MCP Apps', viewSummary(tool.view) ?? 'No catalogued view'],
        ]}
      />
      <h3>Use from your AI client</h3>
      <p>
        Ask your client to inspect <code>{name}</code> on <code>{tool.connection}</code> and explain the required inputs
        before requesting a call. The host needs discovery access.
      </p>
      <button type="button" onClick={() => copy(name, 'Tool name')}>
        Copy tool name
      </button>
      <h3>Example arguments</h3>
      <p class="meta">
        Replace placeholders and check required fields against the schema. This sample may omit nested or optional
        fields. Nothing runs here.
      </p>
      <pre>{example}</pre>
      <button type="button" onClick={() => copy(example, 'Arguments')}>
        Copy example arguments
      </button>{' '}
      <span role="status">{feedback}</span>
      <details open>
        <summary>Input schema</summary>
        <pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre>
      </details>
      {tool.outputSchema && (
        <details>
          <summary>Output schema</summary>
          <pre>{JSON.stringify(tool.outputSchema, null, 2)}</pre>
        </details>
      )}
      {tool.annotations && (
        <details>
          <summary>Upstream annotations</summary>
          <pre>{JSON.stringify(tool.annotations, null, 2)}</pre>
        </details>
      )}
      <h3>Access and approvals</h3>
      <Resource state={profiles} now={now} label="the exposure profile">
        {({ effective }) => (
          <p>
            {toolInScope(effective, connectionId, name) ? 'In scope' : 'Excluded'} · {MODE_LABELS[effective.mode]}
            {effective.pinned.includes(toolRef(connectionId, name)) ? ' · Pinned' : ''}
          </p>
        )}
      </Resource>
      <Resource state={policies} now={now} label="your policies">
        {({ items, complete, automatic }) => {
          if (!complete) return <p>Policy list incomplete. Preview unavailable.</p>;
          const rules = policiesFor(items, connectionId, name);
          return (
            <>
              <p class="meta">
                Your rules only. The gateway checks server and tool state, client scopes and instance rules on every
                request.
              </p>
              <OutcomeLine
                label="Discover (mcp:discover)"
                outcome={ruleOutcome(rules, 'discover', tool.risk, automatic)}
              />
              <OutcomeLine label="Invoke (mcp:invoke)" outcome={ruleOutcome(rules, 'invoke', tool.risk, automatic)} />
              <PolicyTable rows={rules} caption="Matching owner policies" />
            </>
          );
        }}
      </Resource>
      <p>
        Approving a definition is separate from approving one call with exact arguments. To withdraw access, quarantine
        the tool or disable its connection. Manage resources and prompts separately on the server page.
      </p>
      <div class="actions">
        <a href={managementLink(tool)}>Manage tool and server</a>
        <a href={href('/approvals')}>Pending calls</a>
        {holds(session.scopes, 'observability:read') ? (
          <a href={href('/observability/audit', { connectionId })}>Server audit log</a>
        ) : (
          <span class="meta">Audit requires observability:read.</span>
        )}
      </div>
    </Panel>
  );
}
