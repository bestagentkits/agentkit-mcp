import type { SwarmLimitsView, SwarmTriggerQuote, SwarmTriggerView } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, KeyValues, Locked, Panel, Resource, Status, useNow } from '../components.js';
import { holds } from '../format.js';
import { GITHUB_PATH, href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { dayEndLabel, formatCap, LIMIT_RANGE, parseLimit } from '../swarm.js';
import {
  COMMENT_NOTES,
  DEFAULT_DAYS,
  decisionLine,
  END_CHOICES,
  outcomeLine,
  parseLogins,
  parseRepository,
  presetLimits,
  ruleStatus,
  SIGN_IN_DAYS,
  triggerChoices,
} from '../swarm-triggers.js';
import { ConfirmButton, MANAGE_SWARM } from './swarm-parts.js';

type Kind = SwarmTriggerView['triggers'][number];

const dollars = (micros: number) => (micros / 1_000_000).toFixed(2);
const date = (at: number) =>
  new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' }).format(at);

/** Make a rule: first see what it would do, then turn it on. Every field has a value that works. */
function NewRule({
  login,
  limits,
  onMade,
}: {
  login: string;
  limits: Pick<SwarmLimitsView, 'perRunMicros' | 'perDayMicros'>;
  onMade: () => void;
}) {
  const { client } = useConsole();
  const preset = presetLimits(limits);
  const [repository, setRepository] = useState('');
  const [triggers, setTriggers] = useState<Kind[]>(['labeled', 'comment']);
  const [others, setOthers] = useState('');
  const [perRun, setPerRun] = useState(dollars(preset.perRun));
  const [perDay, setPerDay] = useState(dollars(preset.perDay));
  const [perMonth, setPerMonth] = useState('');
  const [days, setDays] = useState<number>(DEFAULT_DAYS);
  /** The last dry run, with the form it was asked for: it counts only while the form still says that. */
  const [checked, setChecked] = useState<{ form: string; quote: SwarmTriggerQuote } | null>(null);
  /** The repository of the rule that was just turned on, said where the form was. */
  const [made, setMade] = useState<string | null>(null);
  const done = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (made) done.current?.focus();
  }, [made]);
  const change = useChange<unknown>();
  const result = useRef<HTMLDivElement>(null);
  const busy = change.busy !== null;

  const name = parseRepository(repository);
  const actors = parseLogins(others);
  const run = parseLimit(perRun, null);
  const day = parseLimit(perDay, null);
  const month = perMonth.trim() ? parseLimit(perMonth, null) : undefined;
  const problem =
    repository.trim() === ''
      ? 'Name a repository to go on.'
      : !name
        ? 'Write the repository as owner/name, or paste its GitHub address.'
        : triggers.length === 0
          ? 'Choose at least one event.'
          : !actors
            ? 'Write GitHub names, separated by commas.'
            : run === null || day === null || month === null
              ? `Write each limit in dollars, at least ${formatCap(LIMIT_RANGE.smallest)}.`
              : day < run
                ? 'The limit for a day must hold at least one run.'
                : month !== undefined && month < run
                  ? 'The limit for a month must hold at least one run.'
                  : null;

  const rule =
    problem || !name || !actors || run === null || day === null || month === null
      ? null
      : {
          repository: name,
          triggers,
          actors,
          perRunMicros: run,
          perDayMicros: day,
          ...(month !== undefined && { perMonthMicros: month }),
          expiresInDays: days,
        };
  const form = JSON.stringify(rule);
  const quote = checked?.form === form ? checked.quote : null;
  useEffect(() => {
    if (quote) result.current?.focus();
  }, [quote]);

  const edited =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setChecked(null);
      setMade(null);
      change.clear();
    };
  const send = async (activate: boolean) => {
    if (!rule) return;
    const label = activate ? 'Turn on' : 'Check what it would do';
    setMade(null);
    await change.run(label, async () => {
      // Say what the text the person just read said.
      const agreed = activate && quote?.updatesDraft ? { updatesDraft: true } : {};
      const answer = await client.post('POST /swarm/triggers', {}, { ...rule, ...agreed, activate });
      if (!answer.ok) return answer;
      if (activate) {
        setRepository('');
        setChecked(null);
        setMade(rule.repository);
        onMade();
      } else setChecked({ form, quote: answer.data });
      return answer;
    });
  };

  const found = quote ? decisionLine(quote) : null;
  return (
    <Panel title="New rule" id="swarm-new-rule">
      {made ? (
        <p ref={done} tabIndex={-1} role="status">
          The rule for {made} is on. It is listed under “Your rules”.
        </p>
      ) : null}
      <form
        class="swarm-rule-form"
        noValidate
        onSubmit={(event: Event) => {
          event.preventDefault();
          void send(false);
        }}
      >
        <label class="field">
          <span class="field-label">Repository</span>
          <input
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            placeholder="owner/name"
            value={repository}
            onInput={(event: InputEvent) => edited(setRepository)(event.currentTarget.value)}
          />
        </label>
        <fieldset>
          <legend>Start work when</legend>
          {triggerChoices(login.toLowerCase()).map(({ kind, label }) => (
            <label key={kind} class="field field-check">
              <input
                type="checkbox"
                checked={triggers.includes(kind)}
                onChange={(event: InputEvent) =>
                  edited(setTriggers)(
                    (event.currentTarget as HTMLInputElement).checked
                      ? [...triggers, kind]
                      : triggers.filter((other) => other !== kind),
                  )
                }
              />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <label class="field">
          <span class="field-label">Who else may start it (optional)</span>
          <input
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            placeholder="GitHub names, separated by commas"
            aria-describedby="swarm-rule-actors"
            value={others}
            onInput={(event: InputEvent) => edited(setOthers)(event.currentTarget.value)}
          />
        </label>
        <p class="meta" id="swarm-rule-actors">
          You (@{login}) always can. Anybody else must be named here and may push to the repository. You pay for what
          they start.
        </p>
        <div class="swarm-rule-limits">
          <label class="field">
            <span class="field-label">Most for one run, in dollars</span>
            <input
              type="text"
              inputMode="decimal"
              autocomplete="off"
              value={perRun}
              onInput={(event: InputEvent) => edited(setPerRun)(event.currentTarget.value)}
            />
          </label>
          <label class="field">
            <span class="field-label">Most in one day, in dollars</span>
            <input
              type="text"
              inputMode="decimal"
              autocomplete="off"
              value={perDay}
              onInput={(event: InputEvent) => edited(setPerDay)(event.currentTarget.value)}
            />
          </label>
          <label class="field">
            <span class="field-label">Most in one month, in dollars (optional)</span>
            <input
              type="text"
              inputMode="decimal"
              autocomplete="off"
              value={perMonth}
              onInput={(event: InputEvent) => edited(setPerMonth)(event.currentTarget.value)}
            />
          </label>
          <label class="field">
            <span class="field-label">The rule ends after</span>
            <select value={days} onChange={(event: InputEvent) => edited(setDays)(Number(event.currentTarget.value))}>
              {END_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {choice} days
                </option>
              ))}
            </select>
          </label>
        </div>
        <p class="meta" id="swarm-rule-problem" aria-live="polite">
          {problem ?? 'Nothing is turned on until you say so.'}
        </p>
        <div class="actions">
          <button
            type="submit"
            class={found?.canActivate ? undefined : 'primary'}
            disabled={busy || problem !== null}
            aria-describedby="swarm-rule-problem"
          >
            Check what it would do
          </button>
        </div>
      </form>
      {quote && found ? (
        <div ref={result} tabIndex={-1} class="swarm-card swarm-rule-quote">
          <h3>What would happen</h3>
          <p>{found.text}</p>
          <KeyValues
            items={[
              ['Repository', name],
              ['One run', `up to ${formatCap(quote.estimate.perRunMicros)}`],
              [
                'One UTC day',
                `up to ${formatCap(quote.estimate.perDayMicros)}, at most ${quote.estimate.runsPerDay} ${quote.estimate.runsPerDay === 1 ? 'run' : 'runs'}`,
              ],
              [
                'One UTC month',
                quote.estimate.perMonthMicros === undefined
                  ? 'No monthly rule limit'
                  : `up to ${formatCap(quote.estimate.perMonthMicros)}, ${formatCap(quote.estimate.reservedThisMonthMicros ?? 0)} already reserved`,
              ],
              ['Ends', date(Date.now() + days * 86_400_000)],
              ['Model', quote.estimate.model === 'deepseek-flash' ? 'DeepSeek Flash' : quote.estimate.model],
            ]}
          />
          <p class="meta">
            Each run counts in full for the day and month when the rule reserves its limit, even if it costs less or you
            cancel. Earlier rules for this repository count too. You cannot raise a run’s limit once it starts.
          </p>
          <p class="meta">
            {quote.updatesDraft
              ? 'It opens draft pull requests and, when their checks fail, may push up to two further commits to them. Nothing is merged or marked ready.'
              : 'It opens draft pull requests only; nothing is merged.'}{' '}
            These are test prices. AgentKit charges nothing.
          </p>
          <p class="meta">{COMMENT_NOTES[quote.comments]}</p>
          {found.canActivate ? (
            <div class="actions">
              <button type="button" class="primary" disabled={busy} onClick={() => void send(true)}>
                Turn on
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {change.last && !change.last.result.ok ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={() => null} />
      ) : null}
    </Panel>
  );
}

function RuleCard({
  rule,
  login,
  now,
  busy,
  onChange,
}: {
  rule: SwarmTriggerView;
  login: string | null;
  now: number;
  busy: boolean;
  onChange: (action: 'pause' | 'resume' | 'revoke') => void;
}) {
  const { label, tone } = ruleStatus(rule, now);
  const over = rule.state === 'revoked' || now >= rule.expiresAt;
  const events = triggerChoices(rule.assignee).filter(({ kind }) => rule.triggers.includes(kind));
  return (
    <li class="swarm-card">
      <div class="swarm-card-head">
        <h3>{rule.repository}</h3>
        <Status tone={tone}>{label}</Status>
      </div>
      <p class="meta">Starts when: {events.map((event) => event.label).join('; ')}.</p>
      <KeyValues
        items={[
          [
            'Who may start it',
            [login ? `you (@${login})` : 'you', ...rule.actors.map((name) => `@${name}`)].join(', '),
          ],
          [
            'Spends at most',
            `${formatCap(rule.perRunMicros)} a run, ${formatCap(rule.perDayMicros)} a day${rule.perMonthMicros === undefined ? '' : `, ${formatCap(rule.perMonthMicros)} a month`}`,
          ],
          [over ? 'Ran until' : 'Ends', date(rule.expiresAt)],
        ]}
      />
      {rule.commentsBlocked && !over ? <p class="meta">{COMMENT_NOTES.permission_missing}</p> : null}
      {rule.lastOutcomes.length > 0 ? (
        <details class="swarm-more" open={!over}>
          <summary>What happened last</summary>
          <ul class="swarm-outcomes">
            {rule.lastOutcomes.slice(0, 5).map((outcome) => (
              <li key={`${outcome.at} ${outcome.issue} ${outcome.kind}`}>
                {outcomeLine(outcome)} <span class="meta">{dayEndLabel(outcome.at)}</span>
                {outcome.runId ? (
                  <>
                    {' '}
                    <a
                      href={href(`/swarm/${segment(outcome.runId)}`)}
                      aria-label={`See the run of issue ${outcome.issue}`}
                    >
                      See the run
                    </a>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : over ? null : (
        <p class="meta">Nothing has happened yet. Add the label or write the command on an issue to try it.</p>
      )}
      {rule.state === 'revoked' ? null : (
        <div class="actions">
          {over ? null : rule.state === 'paused' ? (
            <button
              type="button"
              disabled={busy}
              aria-label={`Resume the rule for ${rule.repository}`}
              onClick={() => onChange('resume')}
            >
              Resume
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              aria-label={`Pause the rule for ${rule.repository}`}
              onClick={() => onChange('pause')}
            >
              Pause
            </button>
          )}
          <ConfirmButton
            label="End this rule"
            keepLabel="Keep the rule"
            busy={busy}
            consequences={`Nothing new starts for ${rule.repository}, and work this rule started stops at once and cannot continue. Open draft pull requests stay on GitHub. You cannot undo this; you can make a new rule.`}
            onConfirm={() => onChange('revoke')}
          />
        </div>
      )}
    </li>
  );
}

function Rules() {
  const { client } = useConsole();
  const now = useNow();
  const github = useResource(() => client.get('GET /swarm/github'), []);
  const limits = useResource(() => client.get('GET /swarm/limits'), []);
  const rules = useResource(() => client.get('GET /swarm/triggers', {}, { limit: 50 }), []);
  const change = useChange<string>();
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (change.last) outcome.current?.focus();
  }, [change.last]);
  const login = github.last?.data.account?.login ?? null;

  const act = async (rule: SwarmTriggerView, action: 'pause' | 'resume' | 'revoke') => {
    const said = {
      pause: `Paused. Nothing new starts for ${rule.repository}; work that is already running goes on.`,
      resume: `On again. New events in ${rule.repository} can start work.`,
      revoke: `Ended. Nothing new starts for ${rule.repository}, and its running work is being stopped.`,
    }[action];
    await change.run(`${action} ${rule.repository}`, async () => {
      const answer = await client.post(`POST /swarm/triggers/{triggerId}/${action}`, { triggerId: rule.id });
      return answer.ok ? { ...answer, data: said } : answer;
    });
    rules.reload();
  };

  return (
    <>
      {change.last ? (
        <div ref={outcome} tabIndex={-1}>
          <ChangeOutcome label={change.last.label} result={change.last.result} success={(said) => said} />
        </div>
      ) : null}
      <Resource state={rules} now={now} label="your rules">
        {({ triggers }) => {
          const live = triggers.filter((rule) => rule.state !== 'revoked');
          const ended = triggers.filter((rule) => rule.state === 'revoked');
          const card = (rule: SwarmTriggerView) => (
            <RuleCard
              key={rule.id}
              rule={rule}
              login={login}
              now={now}
              busy={change.busy !== null}
              onChange={(action) => void act(rule, action)}
            />
          );
          return (
            <Panel title="Your rules" id="swarm-rules">
              {live.length > 0 ? (
                <ul class="swarm-list">{live.map(card)}</ul>
              ) : (
                <p>
                  <strong>No rule yet.</strong> Make one below: name a repository, check what it would do, and turn it
                  on.
                </p>
              )}
              {ended.length > 0 ? (
                <details class="swarm-more">
                  <summary>Ended rules ({ended.length})</summary>
                  <ul class="swarm-list">{ended.map(card)}</ul>
                </details>
              ) : null}
            </Panel>
          );
        }}
      </Resource>
      <Resource state={github} now={now} label="your GitHub connection">
        {({ account }) =>
          account ? (
            <Resource state={limits} now={now} label="your limits">
              {(data) => <NewRule login={account.login} limits={data} onMade={rules.reload} />}
            </Resource>
          ) : (
            <Panel title="New rule" id="swarm-new-rule">
              <p>Connect your GitHub account first. A rule works with the repositories you can push to.</p>
              <p>
                <a class="button-primary" href={GITHUB_PATH}>
                  Connect GitHub
                </a>
              </p>
            </Panel>
          )
        }
      </Resource>
    </>
  );
}

export function SwarmTriggersPage() {
  const { session } = useConsole();
  return (
    <>
      <div class="panel-head">
        <div class="swarm-crumbs">
          <a href={href('/swarm')}>Sessions</a>
          <span aria-hidden="true">›</span>
          <h1>Work from GitHub</h1>
        </div>
      </div>
      {!holds(session.scopes, MANAGE_SWARM) ? (
        <Locked scope={MANAGE_SWARM} what="Work from GitHub" />
      ) : !session.swarmGitHubTriggers ? (
        <p>
          This is not switched on for this gateway, so nothing on GitHub can start work. You can still ask your AI app
          to work on an issue.
        </p>
      ) : (
        <>
          <p>
            Let an issue start work without opening a chat. You decide the repository, who may ask and what it may cost.
            The agent reads the issue and opens a draft pull request for you to review.
          </p>
          <p class="meta">
            Rules stop starting work when you have not opened this console for {SIGN_IN_DAYS} days. Opening Swarm here
            lets them go on.
          </p>
          <Rules />
        </>
      )}
    </>
  );
}
