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

/**
 * Everything a yes allows. What decides it comes first (goal, repository, cost, permissions and who
 * will see the result); the rest is one disclosure away.
 */
function Terms({ approval, now }: { approval: SwarmApprovalView; now: number }) {
  const { terms } = approval;
  const { repository } = terms;
  const issue = repository && !terms.tasks && repository.issue !== null ? `, issue #${repository.issue}` : '';
  return (
    <>
      {titleOf(terms.goal) === terms.goal ? null : <p class="swarm-text">{terms.goal}</p>}
      <KeyValues
        items={[
          [
            'Repository',
            repository ? `${repository.repository}, from ${repository.baseBranch}${issue}` : 'None: it only researches',
          ],
          [
            'Cost limit',
            `${limitAmount(terms.capMicros)}${approval.simulated ? ' (test prices, AgentKit charges nothing)' : ''}`,
          ],
          ['It may', abilitiesLabel(terms.capabilities)],
        ]}
      />
      {terms.reviewFeedback ? (
        <p class="meta">
          A reviewer with push access may request changes on the current draft. The agent can send that review to the
          model and push fixes within the same two attempts and spending limit.
        </p>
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
      <p class="meta">
        Asked <Ago value={approval.createdAt} now={now} />. The request ends{' '}
        {approval.expiresAt > now ? `in ${limitLabel(approval.expiresAt - now)}` : 'now; ask your agent to try again'}.
      </p>
      <details class="swarm-more">
        <summary>Plan, limits and other details</summary>
        {approval.plan ? <Plan lines={approval.plan} /> : null}
        <KeyValues
          items={[
            ...(repository ? [['Base commit', repository.baseSha] as [string, string]] : []),
            ...countLimits(terms),
            ['Time limit', limitLabel(terms.maxDurationMs)],
            ['Privacy', privacyLabel(terms.privacy)],
            ['Model', modelLabel(terms.model)],
            ['Asked by', approval.clientId],
          ]}
        />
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
        <p class="meta">{limitCovers(terms.capabilities.includes('sandbox.exec'))}</p>
      </details>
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
