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
        <a href={href('/settings/permission')}>See Permission mode to undo it</a>
      )}
    </>
  );
}

/**
 * What agents may do with the listed tools, as one sentence: the account's mode and the owner's own
 * rules already folded into one answer per tool, so the page never states the two apart.
 */
export function rulesSentence(
  tools: readonly ToolDetail[],
  policies: OwnerPolicies | undefined,
  paged = false,
): string {
  if (!policies?.complete || tools.length === 0) return '';
  const usable = tools.filter((tool) => tool.enabled && tool.state === 'active');
  const held = tools.filter((tool) => tool.enabled && toolNeedsReview(tool)).length;
  const where = paged ? 'On this page, ' : '';
  const sentence = (text: string) => (where ? where + text.charAt(0).toLowerCase() + text.slice(1) : text);
  const waiting = held ? `; ${held} more ${held === 1 ? 'waits' : 'wait'} for your review` : '';
  if (usable.length === 0) {
    if (held)
      return sentence(`Agents cannot use any tool yet: ${held} ${held === 1 ? 'waits' : 'wait'} for your review.`);
    return sentence('Agents cannot use any of these tools.');
  }
  const count = (rule: Rule) => usable.filter((tool) => ruleOf(policies, tool) === rule).length;
  const [runs, asks, blocked] = [count('allow'), count('approval_required'), count('deny')];
  const these = usable.length === 1 ? 'the tool' : `all ${usable.length} tools`;
  if (runs === usable.length) return sentence(`Agents can use ${these} without asking you${waiting}.`);
  if (asks === usable.length) return sentence(`Agents ask you before using ${these}${waiting}.`);
  if (blocked === usable.length) return sentence(`Agents are blocked from ${these}${waiting}.`);
  const parts = [
    runs ? `use ${runs} without asking you` : null,
    asks ? `ask you first for ${asks}` : null,
    blocked ? `cannot use ${blocked}` : null,
  ].filter((part): part is string => part !== null);
  const list = parts.length === 2 ? parts.join(' and ') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
  return sentence(`Agents ${list}${waiting}.`);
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
