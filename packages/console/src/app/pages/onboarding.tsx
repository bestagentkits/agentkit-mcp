import { Panel, Status } from '../components.js';
import { holds, type Tone } from '../format.js';
import { onboardingSteps, probeConnection, type StepState } from '../onboarding.js';
import { href } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { WorkspaceSummary } from './workspace-summary.js';

const MANAGE = 'mcp:manage';

const STATE_TONES: Record<StepState, Tone> = {
  done: 'ok',
  todo: 'warn',
  blocked: 'unknown',
  optional: 'unknown',
  skipped: 'unknown',
  unknown: 'unknown',
  locked: 'unknown',
  unavailable: 'unknown',
};

const STATE_LABELS: Record<StepState, string> = {
  done: 'done',
  todo: 'to do',
  blocked: 'waiting',
  optional: 'optional',
  skipped: 'not needed',
  unknown: 'unknown',
  locked: 'locked',
  unavailable: 'unavailable',
};

/**
 * First-run setup on the Overview: every step's state comes from a gateway answer, and a read that
 * failed reads as unknown. It reads the connection list, one page of one connection's tools and the
 * exposure profile, nothing more.
 */
export function GettingStarted({ pending, generation }: { pending: string | undefined; generation: number }) {
  const { client, session, capabilities } = useConsole();
  const manage = holds(session.scopes, MANAGE);
  const connections = useResource(
    manage ? () => client.get('GET /connections', {}, { limit: 100 }) : null,
    [manage, generation],
    60000,
  );
  const probe = probeConnection(connections.result?.ok ? connections.result.data : undefined);
  const tools = useResource(
    probe ? () => client.get('GET /connections/{id}/tools', { id: probe.id }, { limit: 1 }) : null,
    [probe?.id, generation],
    60000,
  );
  const profiles = useResource(
    manage ? () => client.get('GET /profiles', {}, { limit: 1 }) : null,
    [manage, generation],
    60000,
  );
  const { steps, complete } = onboardingSteps({
    scopes: session.scopes,
    capabilities,
    connections: connections.result,
    tools: tools.result,
    profiles: profiles.result,
  });
  const loading = connections.loading || tools.loading || profiles.loading;

  const all = connections.result?.ok ? connections.result.data : undefined;
  return (
    <>
      <WorkspaceSummary
        generation={generation}
        pending={pending}
        verified={complete}
        connected={
          all
            ? String(all.items.filter((item) => item.enabled && item.status === 'connected').length) +
              (all.nextOffset !== null ? ' on first page' : '')
            : connections.loading
              ? undefined
              : 'Unavailable'
        }
      />
      <details class="setup-guide">
        <summary>Server setup checklist</summary>
        <Panel
          title={complete ? 'Setup' : 'Get started'}
          id="get-started"
          actions={
            <button
              type="button"
              disabled={loading}
              onClick={() => {
                connections.reload();
                tools.reload();
                profiles.reload();
              }}
            >
              Check again
            </button>
          }
        >
          {complete ? (
            <p>
              <Status tone="ok">ready</Status> A connection answers and has tools agents can discover. Optional steps
              below tune what they see.
            </p>
          ) : (
            <p class="meta">
              Each step reflects what the gateway reports now; nothing is assumed. Agents connect to this gateway’s MCP
              endpoint with their own token.
            </p>
          )}
          <ol class="steps" aria-busy={loading}>
            {steps.map((step) => (
              <li key={step.id} class={`step step-${STATE_TONES[step.state]}`}>
                <span class="step-marker" aria-hidden="true" />
                <div class="step-body">
                  <div class="step-head">
                    <strong>{step.title}</strong>{' '}
                    <Status tone={STATE_TONES[step.state]}>{STATE_LABELS[step.state]}</Status>
                  </div>
                  <div class="meta">{step.detail}</div>
                  {step.action && step.state !== 'done' ? (
                    <a class="step-action" href={href(step.action.path)}>
                      {step.action.label} <span aria-hidden="true">→</span>
                    </a>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        </Panel>
      </details>
    </>
  );
}
