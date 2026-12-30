import type { SwarmApprovalView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { KeyValues } from '../components.js';
import { Icon } from '../icons.js';
import {
  abilitiesLabel,
  countLimits,
  limitAmount,
  limitCovers,
  limitLabel,
  modelLabel,
  privacyLabel,
  titleOf,
} from '../swarm.js';
import { Ago, Plan, StopApp } from './swarm-parts.js';

/** Everything a yes allows, and nothing the person has to look up. */
function Terms({ approval, now }: { approval: SwarmApprovalView; now: number }) {
  const { terms } = approval;
  const { repository } = terms;
  return (
    <>
      {titleOf(terms.goal) === terms.goal ? null : <p class="swarm-text">{terms.goal}</p>}
      {approval.plan ? <Plan lines={approval.plan} /> : null}
      <KeyValues
        items={[
          [
            'Repository',
            repository ? `${repository.repository}, from ${repository.baseBranch}` : 'None: it only researches',
          ],
          ...(repository && !terms.tasks
            ? [['Issue', repository.issue === null ? 'None' : `#${repository.issue}`] as [string, string]]
            : []),
          ...(repository ? [['Base commit', repository.baseSha] as [string, string]] : []),
          [
            'Limit',
            `${limitAmount(terms.capMicros)}${approval.simulated ? ' (test prices, AgentKit charges nothing)' : ''}`,
          ],
          ...countLimits(terms),
          ['Time limit', limitLabel(terms.maxDurationMs)],
          ['Privacy', privacyLabel(terms.privacy)],
          ['It may', abilitiesLabel(terms.capabilities)],
          ['Model', modelLabel(terms.model)],
          ['Asked by', approval.clientId],
        ]}
      />
      {terms.reviewFeedback ? (
        <p class="meta">
          A reviewer with push access may request changes on the current draft. The agent can send that review to the
          model and push fixes within the same two attempts and spending limit.
        </p>
      ) : null}
      {terms.acceptanceChecks ? (
        <p class="meta">
          <strong>Checks requested</strong> {terms.acceptanceChecks}
        </p>
      ) : null}
      {terms.tasks?.map(({ id, title, instructions }) =>
        instructions ? (
          <details key={id} class="swarm-more">
            <summary>What the agent gets: {titleOf(title)}</summary>
            <p class="swarm-text">{instructions}</p>
          </details>
        ) : null,
      )}
      {terms.instructions && terms.instructions !== terms.goal && !terms.tasks ? (
        <details class="swarm-more">
          <summary>Full instructions</summary>
          <p class="swarm-text">{terms.instructions}</p>
        </details>
      ) : null}
      {repository && terms.capabilities.includes('repo.publish_draft') ? (
        <p class="meta">
          {terms.tasks
            ? 'Each draft pull request has the title of its issue, links to it and shows its change'
            : repository.issue === null
              ? 'The draft pull request shows the change, the start of the goal'
              : 'The draft pull request has the title of the issue, links to it and shows the change'}{' '}
          and the agent’s summary, checks, open points and cost to everyone who can read {repository.repository}.
          {terms.capabilities.includes('repo.update_draft')
            ? ' When its checks fail, the agent may push further commits to that draft, within the same limit. Nothing is merged or marked ready.'
            : ''}
        </p>
      ) : null}
      <p class="meta">{limitCovers(terms.capabilities.includes('sandbox.exec'))}</p>
      <p class="meta">
        Asked <Ago value={approval.createdAt} now={now} />. The request ends{' '}
        {approval.expiresAt > now ? `in ${limitLabel(approval.expiresAt - now)}` : 'now; ask your agent to try again'}.
      </p>
    </>
  );
}

/** A request to start: one row, and the full terms with the answers once opened. */
export function StartRequest({
  approval,
  now,
  busy,
  onDecide,
  onStopApp,
  expanded = false,
}: {
  /** Terms and answers in sight at once, for a page that shows one request alone. */
  expanded?: boolean;
  approval: SwarmApprovalView;
  now: number;
  busy: boolean;
  onDecide: (decision: 'approved' | 'denied') => void;
  onStopApp: () => void;
}) {
  const [toggled, setOpen] = useState(false);
  const open = expanded || toggled;
  const { terms } = approval;
  const id = `swarm-terms-${approval.approvalId}`;
  return (
    <li class="swarm-card swarm-request">
      <div class="swarm-row">
        <span class="swarm-mark tone-warn" aria-hidden="true">
          <Icon name="swarm" />
        </span>
        <div class="swarm-row-main">
          <h3>{titleOf(terms.goal)}</h3>
          <span class="meta">
            {approval.clientId}, up to {limitAmount(terms.capMicros)}
            {terms.repository ? ` in ${terms.repository.repository}` : ''}
          </span>
        </div>
        {expanded ? null : (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            aria-label={`Review: ${titleOf(terms.goal)}`}
            onClick={() => setOpen(!open)}
          >
            Review
          </button>
        )}
      </div>
      {open ? (
        <div class="swarm-terms" id={id}>
          <Terms approval={approval} now={now} />
          <div class="actions">
            <button type="button" class="primary" disabled={busy} onClick={() => onDecide('approved')}>
              Approve
            </button>
            <button type="button" disabled={busy} onClick={() => onDecide('denied')}>
              Decline
            </button>
            <StopApp busy={busy} onConfirm={onStopApp} />
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** Allowed but not started: money it may still spend, so it stays in sight until an agent uses it. */
export function ApprovedRequest({ approval, now }: { approval: SwarmApprovalView; now: number }) {
  const { terms } = approval;
  return (
    <li class="swarm-card">
      <div class="swarm-row">
        <span class="swarm-mark tone-ok" aria-hidden="true">
          <Icon name="swarm" />
        </span>
        <div class="swarm-row-main">
          <h3>{titleOf(terms.goal)}</h3>
          <span class="meta">
            {terms.repository ? `${terms.repository.repository} · ` : ''}
            Limit {limitAmount(terms.capMicros)}
            {countLimits(terms).map(([name, amount]) => ` · ${name}: ${amount}`)}
            {approval.simulated ? ' (test prices, AgentKit charges nothing)' : ''}
          </span>
          <span class="meta">
            Asked by {approval.clientId}.{' '}
            {approval.expiresAt > now
              ? `Your approval ends in ${limitLabel(approval.expiresAt - now)} if it is not used.`
              : 'Your approval ended unused.'}
          </span>
        </div>
      </div>
    </li>
  );
}
