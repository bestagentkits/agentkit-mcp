import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Panel } from '../components.js';
import { providerName, titleOf } from '../swarm.js';
import { type Changes, count, percent, type StatusEntry, statusByAgent, type Transcript } from '../swarm-transcript.js';
import { DiffView } from './swarm-parts.js';

const PARTS = {
  instructions: 'Instructions',
  tools: 'Tools',
  messages: 'Conversation',
  tool_results: 'Tool results',
} as const;
const TODO = {
  completed: { label: 'Done', mark: '✓' },
  in_progress: { label: 'In progress', mark: '◐' },
  pending: { label: 'To do', mark: '○' },
} as const;

/** The code changes in a dialog, which keeps the focus and closes with Escape. */
function ChangesDialog({ changes, onClose }: { changes: Changes; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => opener?.focus();
  }, []);
  return (
    <dialog class="swarm-dialog" ref={dialog} aria-labelledby="swarm-changes-title" onClose={onClose}>
      <div class="panel-head">
        <h2 id="swarm-changes-title">Code changes</h2>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
      <DiffView label="Code changes" diff={changes.diff} />
      {changes.truncated ? <p class="meta">The changes are large, so only part of them is shown.</p> : null}
    </dialog>
  );
}

function Context({ context }: { context: StatusEntry['context'] }) {
  if (!context) return <p class="meta">Not available yet.</p>;
  const { usedTokens, windowTokens, estimate } = context;
  return (
    <>
      {windowTokens > 0 ? (
        <meter class="swarm-meter" min={0} max={windowTokens} value={usedTokens} aria-label="Context in use" />
      ) : null}
      <details class="swarm-more">
        <summary>
          {percent(usedTokens, windowTokens)} used · {count(usedTokens)} of{' '}
          {windowTokens > 0 ? count(windowTokens) : 'an unknown number of'} tokens
        </summary>
        {estimate.length === 0 ? (
          <p class="meta">No breakdown available.</p>
        ) : (
          <>
            <dl class="swarm-facts">
              {estimate.map(({ part, tokens }) => (
                <div key={part}>
                  <dt>{PARTS[part] ?? part}</dt>
                  <dd>
                    {count(tokens)} · {percent(tokens, usedTokens)}
                  </dd>
                </div>
              ))}
            </dl>
            <p class="meta">The split is an estimate.</p>
          </>
        )}
      </details>
    </>
  );
}

/** What one agent works with and on: model, context, connected tools, changes and checklist. */
export function RunInsight({ run, transcript }: { run: SwarmRunView; transcript: Transcript }) {
  const [chosen, setChosen] = useState('');
  const [open, setOpen] = useState(false);
  if (transcript.link === 'loading') return null;
  if (transcript.link === 'unavailable') {
    return (
      <Panel title="Agent details" id="swarm-insight">
        <p class="meta">Model, context, tools and checklist are not available for this run.</p>
      </Panel>
    );
  }
  const agents = statusByAgent(transcript.entries);
  const listed = run.assignments.filter((agent) => agents.has(agent.id));
  const latest = [...agents.values()].sort((a, b) => b.status.seq - a.status.seq)[0];
  const agent = agents.get(chosen) ?? latest;
  if (!agent) {
    return (
      <Panel title="Agent details" id="swarm-insight">
        <p class="meta">No agent has reported its details yet.</p>
      </Panel>
    );
  }
  const { status, changes } = agent;
  const done = status.todos.filter((todo) => todo.state === 'completed').length;
  return (
    <>
      <Panel title="Agent details" id="swarm-insight">
        {listed.length > 1 ? (
          <label class="field">
            Agent
            <select value={status.assignmentId} onChange={(event) => setChosen(event.currentTarget.value)}>
              {listed.map(({ id, title }) => (
                <option key={id} value={id}>
                  {titleOf(title)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <dl class="swarm-facts">
          <div>
            <dt>Provider</dt>
            <dd>{status.model.provider ? providerName(status.model.provider) : 'Not available'}</dd>
          </div>
          <div>
            <dt>Model</dt>
            <dd>{status.model.model || 'Not available'}</dd>
          </div>
          <div>
            <dt>Effort</dt>
            <dd>{status.model.effort ?? 'Not set'}</dd>
          </div>
        </dl>
      </Panel>
      <Panel title="Context window" id="swarm-context">
        <Context context={status.context} />
      </Panel>
      <Panel title="Checklist" id="swarm-todos">
        {status.todos.length === 0 ? (
          <p class="meta">The agent has no checklist.</p>
        ) : (
          <>
            <p class="meta">
              {done} of {status.todos.length} done
            </p>
            <ul class="swarm-todos">
              {status.todos.map((todo, index) => (
                <li key={index} class={`todo-${todo.state}`}>
                  <span aria-hidden="true">{TODO[todo.state]?.mark}</span>
                  <span class="swarm-todo-text">{todo.text}</span>
                  <span class="meta">{TODO[todo.state]?.label}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>
      <Panel title="Code changes" id="swarm-changes-summary">
        {changes ? (
          <>
            <p>
              <span class="swarm-added">+{count(changes.added)}</span>{' '}
              <span class="swarm-removed">−{count(changes.removed)}</span> lines in {count(changes.files)}{' '}
              {changes.files === 1 ? 'file' : 'files'}
            </p>
            {changes.diff ? (
              <button type="button" onClick={() => setOpen(true)}>
                View changes
              </button>
            ) : null}
            {open && changes.diff ? <ChangesDialog changes={changes} onClose={() => setOpen(false)} /> : null}
          </>
        ) : (
          <p class="meta">Nothing saved yet.</p>
        )}
      </Panel>
      <Panel title="Connectors" id="swarm-connectors">
        {status.connectors.length === 0 ? (
          <p class="meta">No connected tools.</p>
        ) : (
          <dl class="swarm-facts">
            {status.connectors.map(({ name, tools }) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>
                  {count(tools)} {tools === 1 ? 'tool' : 'tools'}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </Panel>
    </>
  );
}
