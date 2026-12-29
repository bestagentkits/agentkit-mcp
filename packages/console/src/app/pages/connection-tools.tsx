import type {
  PermissionsView,
  PermissionTightenEnvelope,
  ProfileView,
  ToolDetail,
} from '@agentkit-mcp/core/console-api';
import { OverflowMenu, Status } from '../components.js';
import { policiesFor, ruleOutcome, toolRef } from '../exposure.js';
import { codeLabel } from '../format.js';
import { safeExternalUrl } from '../links.js';
import { href } from '../router.js';
import type { OwnerPolicies } from './exposure.js';
import { holdReason, pinState, toolNeedsReview } from './tool-state.js';
import { ToolState } from './tool-view.js';

const GROUPS = [
  ['read', 'Read'],
  ['write', 'Change'],
  ['destructive', 'Delete'],
  ['unknown', 'Not classified'],
] as const;

type Rule = 'allow' | 'approval_required' | 'deny';
const RULE_LABELS: Record<Rule, string> = { allow: 'Runs', approval_required: 'Asks first', deny: 'Blocked' };
type Stricter = 'approval_required' | 'deny';
const TIGHTEN_LABELS: Record<Stricter, string> = { approval_required: 'Always ask', deny: 'Block' };
const STRICTER: Record<Rule, readonly Stricter[]> = {
  allow: ['approval_required', 'deny'],
  approval_required: ['deny'],
  deny: [],
};

export const ruleOf = (policies: OwnerPolicies, tool: Pick<ToolDetail, 'connectionId' | 'name' | 'risk'>): Rule =>
  ruleOutcome(policiesFor(policies.items, tool.connectionId, tool.name), 'invoke', tool.risk, policies.automatic)
    .effect;

/**
 * What making a tool stricter did. The console only tightens, so it names the page that undoes it:
 * the one the gateway reports, else this console's permission page.
 */
export function TightenedNote({ label, data }: { label: string; data: PermissionTightenEnvelope }) {
  const account = safeExternalUrl(data.permissions.settingsUrl);
  return (
    <>
      <Status tone="ok">done</Status>{' '}
      {data.changed ? `${label}. It applies from the next call.` : `Nothing changed: “${label}” already held.`}{' '}
      {account ? (
        <a href={account} target="_blank" rel="noopener noreferrer">
          Undo it on your account page
        </a>
      ) : (
        <a href={href('/settings/permission')}>Undo it under Permission</a>
      )}
    </>
  );
}

/** What the owner's own rules do with the listed tools, in one sentence. */
export function rulesSentence(tools: readonly ToolDetail[], policies: OwnerPolicies | undefined): string {
  if (!policies?.complete || tools.length === 0) return '';
  const count = (rule: Rule) => tools.filter((tool) => ruleOf(policies, tool) === rule).length;
  const [runs, asks, blocked] = [count('allow'), count('approval_required'), count('deny')];
  return [
    runs ? `${runs} run without asking` : null,
    asks ? `${asks} ask you first` : null,
    blocked ? `${blocked} blocked` : null,
  ]
    .filter(Boolean)
    .join(', ');
}

export interface ToolListProps {
  rows: readonly ToolDetail[];
  policies: OwnerPolicies | undefined;
  profile: ProfileView | undefined;
  overrides: PermissionsView['overrides'] | undefined;
  link: (name: string) => string;
  busy: boolean;
  onEnable: (tool: ToolDetail, enabled: boolean) => void;
  onPin: (tool: ToolDetail, pin: boolean) => void;
  onTighten: (tool: ToolDetail, mode: 'ask' | 'deny') => void;
}

/** The tools of one server, grouped by what they can do, each with its own control. */
export function ToolList({ rows, ...props }: ToolListProps) {
  return (
    <>
      {GROUPS.map(([risk, label]) => {
        const group = rows.filter((row) => (risk === 'unknown' ? !isKnown(row.risk) : row.risk === risk));
        if (group.length === 0) return null;
        return (
          <section key={risk} class="tool-group" aria-labelledby={`tools-${risk}`}>
            <h2 id={`tools-${risk}`}>
              {label} <span class="count">{group.length}</span>
            </h2>
            <ul class="tool-rows">
              {group.map((tool) => (
                <ToolRow key={tool.name} tool={tool} {...props} />
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}

const isKnown = (risk: string) => risk === 'read' || risk === 'write' || risk === 'destructive';

function ToolRow({
  tool,
  policies,
  profile,
  overrides,
  link,
  busy,
  onEnable,
  onPin,
  onTighten,
}: Omit<ToolListProps, 'rows'> & { tool: ToolDetail }) {
  const pin = pinState(profile, toolRef(tool.connectionId, tool.name));
  const review = toolNeedsReview(tool);
  const rule = policies?.complete ? ruleOf(policies, tool) : undefined;
  const override = overrides?.find((item) => item.connectionId === tool.connectionId && item.tool === tool.name);
  return (
    <li>
      <a class="tool-name" href={link(tool.name)}>
        {tool.title ?? tool.name}
      </a>
      <span class="tool-about">
        {tool.description ? <span class="tool-description">{tool.description}</span> : null}
        {review ? <span class="meta">{holdReason(tool)}</span> : null}
        {tool.pendingUpdate ? <span class="meta">newer version available</span> : null}
      </span>
      <span class="tool-controls">
        {!tool.enabled || tool.state !== 'active' ? <ToolState tool={tool} /> : null}
        {review ? (
          <a href={link(tool.name)} aria-label={`Review ${tool.name}`}>
            Review
          </a>
        ) : null}
        {rule && tool.enabled && tool.state === 'active' ? (
          <span
            class={`rule rule-${rule}`}
            title={override ? `Your own choice: ${codeLabel(override.mode)}` : 'From your permission mode and policies'}
          >
            {RULE_LABELS[rule]}
          </span>
        ) : null}
        {pin.pinned ? <span class="meta">Pinned</span> : null}
        <OverflowMenu label={`Actions for ${tool.name}`}>
          {/* One-way changes are explicit choices, never a value that changes by arrowing through a list. */}
          {rule && tool.enabled && tool.state === 'active'
            ? STRICTER[rule].map((value) => (
                <button
                  key={value}
                  type="button"
                  disabled={busy}
                  aria-label={`${TIGHTEN_LABELS[value]}: ${tool.name}`}
                  onClick={() => onTighten(tool, value === 'deny' ? 'deny' : 'ask')}
                >
                  {TIGHTEN_LABELS[value]}
                </button>
              ))
            : null}
          <button
            type="button"
            onClick={() => onEnable(tool, !tool.enabled)}
            disabled={busy}
            aria-label={`${tool.enabled ? 'Disable' : 'Enable'} ${tool.name}`}
          >
            {tool.enabled ? 'Disable' : 'Enable'}
          </button>
          <button
            type="button"
            onClick={() => onPin(tool, !pin.pinned)}
            disabled={busy || pin.blocked !== null}
            title={pin.blocked ?? undefined}
            aria-label={`${pin.pinned ? 'Unpin' : 'Pin'} ${tool.name}`}
          >
            {pin.pinned ? 'Unpin' : 'Pin'}
          </button>
        </OverflowMenu>
      </span>
    </li>
  );
}
