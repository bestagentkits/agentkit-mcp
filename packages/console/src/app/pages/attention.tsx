import type {
  AttentionRuleEnvelopeView,
  AttentionRuleView,
  IncidentEnvelopeView,
} from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { type RuleForm, ruleChange, ruleForm, SEVERITY_CHOICES } from '../attention-rules.js';
import { ChangeOutcome, DataTable, type InputEvent, Panel, Resource, Status, Time, useNow } from '../components.js';
import { holds } from '../format.js';
import { useChange, useConsole, useResource } from '../state.js';

const MANAGE = 'mcp:manage';

export type IncidentAction = 'acknowledge' | 'resolve';

/** The actions an incident in `status` offers: open ones can be acknowledged, unresolved ones resolved. */
export function incidentActions(status: string): IncidentAction[] {
  if (status === 'open') return ['acknowledge', 'resolve'];
  if (status === 'acknowledged') return ['resolve'];
  return [];
}

/** Acknowledging and resolving incidents: one change at a time, each sent once. */
export function useIncidentActions(onDone: () => void) {
  const { client, session } = useConsole();
  const change = useChange<IncidentEnvelopeView>();
  const allowed = holds(session.scopes, MANAGE);
  const run = async (id: string, title: string, action: IncidentAction) => {
    const result = await change.run(`${action === 'acknowledge' ? 'Acknowledge' : 'Resolve'} “${title}”`, () =>
      action === 'acknowledge'
        ? client.post('POST /observability/incidents/{id}/acknowledge', { id })
        : client.post('POST /observability/incidents/{id}/resolve', { id }),
    );
    if (result) onDone();
  };
  return { allowed, change, run };
}

export function IncidentActionOutcome({ change }: { change: ReturnType<typeof useIncidentActions>['change'] }) {
  if (!change.last) return null;
  return (
    <ChangeOutcome
      label={change.last.label}
      result={change.last.result}
      success={(data) => (
        <>
          <Status tone="ok">{data.incident.status}</Status> {data.incident.title}
          {data.incident.status === 'resolved'
            ? '. It opens again if the condition comes back after its cooldown.'
            : '. It stays in the inbox until it recovers or you resolve it.'}
        </>
      )}
    />
  );
}

const unitText = (rule: AttentionRuleView) => (rule.thresholdUnit ? ` ${rule.thresholdUnit}` : '');

/** The Attention Inbox rules and, for a session with mcp:manage, an editor for one of them. */
export function AttentionRules() {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const rules = useResource(() => client.get('GET /observability/attention/rules'), []);
  const change = useChange<AttentionRuleEnvelopeView>();
  const [editing, setEditing] = useState<{ rule: AttentionRuleView; before: RuleForm; form: RuleForm } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const open = (rule: AttentionRuleView) => {
    const form = ruleForm(rule);
    setEditing({ rule, before: form, form });
    setProblem(null);
    change.clear();
  };
  const set = (patch: Partial<RuleForm>) => editing && setEditing({ ...editing, form: { ...editing.form, ...patch } });
  const save = async () => {
    if (!editing) return;
    const built = ruleChange(editing.rule, editing.before, editing.form);
    if (!built.ok) {
      setProblem(built.message);
      return;
    }
    if (Object.keys(built.change).length === 0) {
      setProblem('Nothing changed.');
      return;
    }
    setProblem(null);
    const result = await change.run(`Update ${editing.rule.rule}`, () =>
      client.patch('PATCH /observability/attention/rules/{rule}', { rule: editing.rule.rule }, built.change),
    );
    if (result?.ok) setEditing(null);
    if (result) rules.reload();
  };

  return (
    <Panel title="Attention rules" id="rules">
      <p class="meta">
        Each rule raises an incident from a signal the gateway already records. Thresholds, delays and snoozes tune
        when; changes are audited.{manage ? '' : ' Changing them needs a session with mcp:manage.'}
      </p>
      <Resource state={rules} now={now} label="attention rules">
        {(data) => (
          <DataTable
            stack
            caption="Rules and their effective settings"
            rows={data.items}
            rowKey={(rule) => rule.rule}
            empty="No rule is reported."
            columns={[
              { header: 'Rule', render: (rule) => <code>{rule.rule}</code> },
              {
                header: 'Threshold',
                render: (rule) =>
                  rule.threshold === null ? (
                    <span class="meta">none</span>
                  ) : (
                    `${rule.threshold}${unitText(rule)}${rule.threshold === rule.thresholdDefault ? ' (default)' : ''}`
                  ),
              },
              { header: 'Sustain', render: (rule) => (rule.sustainMinutes ? `${rule.sustainMinutes} min` : 'at once') },
              { header: 'Severity', render: (rule) => rule.severity ?? <span class="meta">rule’s own</span> },
              { header: 'Cooldown', render: (rule) => (rule.cooldownMinutes ? `${rule.cooldownMinutes} min` : 'none') },
              {
                header: 'Snoozed',
                render: (rule) =>
                  rule.snoozedUntil && Date.parse(rule.snoozedUntil) > now ? (
                    <>
                      until <Time value={rule.snoozedUntil} now={now} />
                    </>
                  ) : (
                    <span class="meta">no</span>
                  ),
              },
              { header: 'Notify', render: (rule) => (rule.notify ? 'yes' : 'no') },
              {
                header: 'Edit',
                render: (rule) =>
                  manage ? (
                    <button type="button" onClick={() => open(rule)} aria-label={`Edit ${rule.rule}`}>
                      Edit
                    </button>
                  ) : null,
              },
            ]}
          />
        )}
      </Resource>
      {editing ? (
        <form
          aria-label={`Edit rule ${editing.rule.rule}`}
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <h3>
            Edit <code>{editing.rule.rule}</code>
          </h3>
          <div class="filters">
            {editing.rule.thresholdUnit ? (
              <label class="field">
                Threshold ({editing.rule.thresholdUnit}, default {editing.rule.thresholdDefault})
                <input
                  inputMode="decimal"
                  value={editing.form.threshold}
                  placeholder="default"
                  onInput={(e: InputEvent) => set({ threshold: e.currentTarget.value })}
                />
              </label>
            ) : null}
            <label class="field">
              Sustain minutes
              <input
                inputMode="numeric"
                value={editing.form.sustainMinutes}
                placeholder="0"
                onInput={(e: InputEvent) => set({ sustainMinutes: e.currentTarget.value })}
              />
            </label>
            {editing.rule.minSamples !== null ? (
              <label class="field">
                Minimum samples
                <input
                  inputMode="numeric"
                  value={editing.form.minSamples}
                  placeholder="1"
                  onInput={(e: InputEvent) => set({ minSamples: e.currentTarget.value })}
                />
              </label>
            ) : null}
            <label class="field">
              Severity
              <select
                value={editing.form.severity}
                onChange={(e: InputEvent) => set({ severity: e.currentTarget.value })}
              >
                {SEVERITY_CHOICES.map((choice) => (
                  <option key={choice} value={choice}>
                    {choice === '' ? 'rule’s own' : choice}
                  </option>
                ))}
              </select>
            </label>
            <label class="field">
              Cooldown minutes
              <input
                inputMode="numeric"
                value={editing.form.cooldownMinutes}
                placeholder="0"
                onInput={(e: InputEvent) => set({ cooldownMinutes: e.currentTarget.value })}
              />
            </label>
            <label class="field">
              Snooze for minutes (0 ends a snooze)
              <input
                inputMode="numeric"
                value={editing.form.snoozeMinutes}
                placeholder="leave as is"
                onInput={(e: InputEvent) => set({ snoozeMinutes: e.currentTarget.value })}
              />
            </label>
            <label class="field field-check">
              <input
                type="checkbox"
                checked={editing.form.notify}
                onChange={(e: InputEvent) => set({ notify: (e.currentTarget as HTMLInputElement).checked })}
              />{' '}
              Notify subscriptions
            </label>
          </div>
          <p class="meta">An empty field restores the default. The gateway checks each value’s bounds.</p>
          {problem ? (
            <p class="notice notice-warn" role="alert">
              {problem}
            </p>
          ) : null}
          <button type="submit" class="primary" disabled={change.busy !== null}>
            {change.busy ? 'Saving…' : 'Save rule'}
          </button>{' '}
          <button type="button" onClick={() => setEditing(null)}>
            Cancel
          </button>
        </form>
      ) : null}
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(data) => (
            <>
              <Status tone="ok">saved</Status> <code>{data.rule.rule}</code> updated.
            </>
          )}
        />
      ) : null}
    </Panel>
  );
}
