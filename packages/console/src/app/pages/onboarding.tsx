import type { RunSummaryView } from '@agentkit-mcp/core/console-api';
import { useEffect, useState } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import { Panel, Status } from '../components.js';
import { holds, type Tone } from '../format.js';
import {
  FIRST_CALL_WINDOW_MS,
  firstCall,
  firstRunCard,
  type OnboardingStep,
  onboardingSteps,
  probeConnection,
  type StepState,
  tryPrompt,
} from '../onboarding.js';
import { href } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useConsole, useResource } from '../state.js';
import { ClientSetup } from './client-setup.js';

const MANAGE = 'mcp:manage';
const READ = 'observability:read';
/** While setup is open, Home re-reads this often so a first call shows up by itself. */
const WAIT_MS = 30_000;
/** What this browser remembers about the first run; a preference, never a secret. */
const FIRST_RUN_KEY = 'akmcp-console-first-run';

type Remembered = 'seen' | 'hidden' | null;

/**
 * A week of calls read moments ago answers again, so moving around the console does not spend the
 * owner's observability queries, which are limited per minute and per day.
 */
const RUNS_FRESH_MS = 45_000;
type Client = ReturnType<typeof useConsole>['client'];
let recentRuns: { at: number; client: Client; answer: Promise<ApiResult<RunSummaryView>> } | undefined;

function weekOfRuns(client: Client): Promise<ApiResult<RunSummaryView>> {
  if (recentRuns?.client === client && Date.now() - recentRuns.at < RUNS_FRESH_MS) return recentRuns.answer;
  const since = new Date(Date.now() - FIRST_CALL_WINDOW_MS).toISOString();
  const answer = client.get('GET /observability/runs', {}, { since });
  recentRuns = { at: Date.now(), client, answer };
  // A failed read is asked again next time.
  void answer.then((result) => {
    if (!result.ok && recentRuns?.answer === answer) recentRuns = undefined;
  });
  return answer;
}

function remembered(): Remembered {
  try {
    const value = window.localStorage.getItem(FIRST_RUN_KEY);
    return value === 'seen' || value === 'hidden' ? value : null;
  } catch {
    return null;
  }
}

function remember(value: 'seen' | 'hidden'): void {
  try {
    window.localStorage.setItem(FIRST_RUN_KEY, value);
  } catch {
    // Storage may be unavailable (private mode); the card is then derived again on the next visit.
  }
}

/** The first-run state on Home, read from the connection list, one tool and the calls of the week. */
export function useOnboarding(generation: number) {
  const { client, session, capabilities } = useConsole();
  const shell = useShellData();
  const manage = holds(session.scopes, MANAGE);
  const read = holds(session.scopes, READ);
  const [memory, setMemory] = useState<Remembered>(remembered);
  const done = memory !== null;
  const connections = useResource(
    manage ? () => client.get('GET /connections', {}, { limit: 100 }) : null,
    [manage, generation],
    done ? 60_000 : WAIT_MS,
  );
  const list = connections.result?.ok ? connections.result.data : undefined;
  const probe = probeConnection(list);
  const tools = useResource(
    probe && !done ? () => client.get('GET /connections/{id}/tools', { id: probe.id }, { limit: 1 }) : null,
    [probe?.id, done, generation],
    WAIT_MS,
  );
  const runs = useResource(
    manage && read && !done ? () => weekOfRuns(client) : null,
    [manage, read, done, generation],
    WAIT_MS,
  );
  const call = firstCall(runs.result, shell.approvals.last?.data.items.length ?? 0);
  const { steps } = onboardingSteps({
    scopes: session.scopes,
    capabilities,
    connections: connections.result,
    tools: tools.result,
    call,
  });
  const card = firstRunCard({
    manage,
    remembered: memory,
    call,
    settled: (!read || runs.result !== undefined) && (!probe || tools.result !== undefined),
    connections: list,
    now: Date.now(),
  });
  // Once a result came back, stop asking: the next visit starts from this.
  useEffect(() => {
    if (call === 'succeeded') remember('seen');
  }, [call]);

  return {
    card,
    steps,
    source: probe?.name,
    connected: list
      ? String(list.items.filter((item) => item.enabled && item.status === 'connected').length) +
        (list.nextOffset !== null ? ' on first page' : '')
      : connections.loading
        ? undefined
        : 'Unavailable',
    loading: connections.loading || tools.loading || runs.loading,
    recheck() {
      connections.reload();
      tools.reload();
      recentRuns = undefined;
      runs.reload();
    },
    hide() {
      remember('hidden');
      setMemory('hidden');
    },
  };
}

const STATE_TONES: Record<StepState, Tone> = {
  done: 'ok',
  todo: 'warn',
  waiting: 'unknown',
  unknown: 'unknown',
  locked: 'unknown',
  unavailable: 'unknown',
};

const STATE_LABELS: Record<StepState, string> = {
  done: 'done',
  todo: 'to do',
  waiting: 'waiting',
  unknown: 'to do',
  locked: 'not allowed',
  unavailable: 'off',
};

function CopyPrompt({ text }: { text: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <div class="try-prompt">
      <pre>{text}</pre>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setFeedback('Copied');
          } catch {
            setFeedback('Select the text above and copy it.');
          }
        }}
      >
        Copy prompt
      </button>{' '}
      <span role="status" class="meta">
        {feedback}
      </span>
    </div>
  );
}

function StepExtra({ step, source }: { step: OnboardingStep; source: string | undefined }) {
  if (step.id === 'connect' && step.state !== 'done') return <ClientSetup />;
  if (step.id === 'try' && (step.state === 'todo' || step.state === 'unknown')) {
    return <CopyPrompt text={tryPrompt(source)} />;
  }
  return null;
}

/** Home's first-run card: three steps until a first result, then the news that it arrived. */
export function FirstRun({ onboarding }: { onboarding: ReturnType<typeof useOnboarding> }) {
  const { card, steps, source, loading, recheck, hide } = onboarding;
  if (card === null) return null;
  if (card === 'received') {
    return (
      <Panel
        title="First result received"
        id="get-started"
        actions={
          <button type="button" onClick={hide}>
            Hide
          </button>
        }
      >
        <p>
          <Status tone="ok">done</Status> Your AI app called AgentKit and got an answer. From here, just ask it.
        </p>
        <details class="more-client">
          <summary>Connect another AI app</summary>
          <ClientSetup />
        </details>
      </Panel>
    );
  }
  return (
    <Panel
      title="Get started"
      id="get-started"
      actions={
        <span class="actions">
          <button type="button" disabled={loading} onClick={recheck}>
            Check again
          </button>
          <button type="button" onClick={hide}>
            Hide
          </button>
        </span>
      }
    >
      <ol class="steps" aria-busy={loading}>
        {steps.map((step) => (
          <li key={step.id} class={`step step-${STATE_TONES[step.state]}`}>
            <span class="step-marker" aria-hidden="true" />
            <div class="step-body">
              <div class="step-head">
                <strong>{step.title}</strong> <Status tone={STATE_TONES[step.state]}>{STATE_LABELS[step.state]}</Status>
              </div>
              <div class="meta">{step.detail}</div>
              {step.action && step.state !== 'done' ? (
                <a class="step-action" href={href(step.action.path)}>
                  {step.action.label} <span aria-hidden="true">→</span>
                </a>
              ) : null}
              <StepExtra step={step} source={source} />
            </div>
          </li>
        ))}
      </ol>
    </Panel>
  );
}
