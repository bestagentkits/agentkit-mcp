import { useEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome, Locked, Panel, RefreshButton, Resource, Status, Time, useNow } from '../components.js';
import { href } from '../router.js';
import { actionLabel, jobLabel, jobOutcome, jobStatus, requestedJob, type SshView, takeLinkedName } from '../ssh.js';
import { useChange, useConsole, useResource } from '../state.js';
import type { Submit } from './ssh-grant.js';
import { Runner } from './ssh-runners.js';
import { AddServer } from './ssh-setup.js';
import { ConfirmButton } from './swarm-parts.js';

type Job = SshView['jobs'][number];
type Grant = SshView['grants'][number];
type Name = (targetId: string) => string;

function Request({
  job,
  name,
  busy,
  submit,
  now,
  linked,
}: {
  job: Job;
  name: Name;
  busy: boolean;
  submit: Submit;
  now: number;
  /** The request the address bar names: it takes the focus once. */
  linked?: boolean;
}) {
  const { session, capabilities } = useConsole();
  const approve = session.scopes.includes('ssh:approve');
  const pending = job.status === 'pending_approval';
  const entry = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (linked) entry.current?.focus();
  }, [linked]);
  return (
    <div class={linked ? 'ssh-entry ssh-linked' : 'ssh-entry'} ref={entry} tabIndex={linked ? -1 : undefined}>
      <div class="server-cell">
        <strong>{jobLabel(job)}</strong> · {name(job.targetId)}
        <Status tone={job.status === 'succeeded' ? 'ok' : pending ? 'warn' : 'unknown'}>
          {pending ? 'waiting for you' : jobStatus(job.status)}
        </Status>
      </div>
      <p class="meta">
        <Time value={job.createdAt} now={now} /> · App <code>{job.clientId}</code> · Job <code>{job.jobId}</code>
        {pending && ` · Expires at ${new Date(job.deadline).toLocaleTimeString()}`}
        {job.preApprovalId && ' · Pre-approved, so you were not asked'}
      </p>
      {job.code === 'version_conflict' && (
        <p class="notice notice-warn">
          The file no longer matches the requested version. Read it again before proposing a new change.
        </p>
      )}
      {job.plan && (
        <details open={linked}>
          <summary>Exact request</summary>
          <pre>{JSON.stringify(job.plan, null, 2)}</pre>
        </details>
      )}
      {job.verification && (
        <div>
          <p>Runner verification · {job.verification.verified ? 'Verified' : 'Unverified'}</p>
          {job.verification.before && (
            <p>
              Before <code>{job.verification.before}</code>
            </p>
          )}
          {job.verification.after && (
            <p>
              After <code>{job.verification.after}</code>
            </p>
          )}
        </div>
      )}
      {!pending && job.receipt && (
        <details>
          <summary>View receipt</summary>
          <pre>{JSON.stringify(job.receipt, null, 2)}</pre>
        </details>
      )}
      {job.traceId && capabilities?.observability && session.scopes.includes('observability:read') && (
        <a href={href(`/observability/traces/${encodeURIComponent(job.traceId)}`)}>View trace if sampled</a>
      )}
      {(job.status === 'outcome_unknown' || job.code === 'outcome_unknown') && (
        <p class="notice notice-warn">Verify the server state before deciding what to do. This request may have run.</p>
      )}
      {pending && approve && (
        <div class="actions">
          {job.plan && (
            <ConfirmButton
              busy={busy}
              label="Approve once"
              keepLabel="Go back"
              consequences={`Allow ${job.clientId} to run the reviewed request on ${name(job.targetId)} once.`}
              onConfirm={() =>
                void submit('Request approved', 'POST /ssh/decide', { jobId: job.jobId, decision: 'approve' })
              }
            />
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void submit('Request denied', 'POST /ssh/decide', { jobId: job.jobId, decision: 'deny' })}
          >
            Deny
          </button>
        </div>
      )}
    </div>
  );
}

/** Which tasks and restarts of one grant run without asking. The preset for each is to ask. */
function Unattended({ grant, server, busy, submit }: { grant: Grant; server: string; busy: boolean; submit: Submit }) {
  const { session } = useConsole();
  const approve = session.scopes.includes('ssh:approve');
  if (!grant.preapprovals.length) return null;
  return (
    <ul class="ssh-choices">
      {grant.preapprovals.map((choice) => {
        const what = actionLabel(choice.actionId, choice.serviceId);
        const set = (approved: boolean) =>
          void submit(approved ? `${what} runs without asking` : `${what} asks you again`, 'POST /ssh/preapprovals', {
            grantId: grant.grantId,
            actionId: choice.actionId,
            ...(choice.serviceId ? { serviceId: choice.serviceId } : {}),
            definition: choice.definition,
            approved,
          });
        return (
          <li key={`${choice.actionId}:${choice.serviceId ?? ''}`}>
            <span>
              <strong>{what}</strong>
              {choice.version && <span class="meta"> · version {choice.version.slice(0, 12)}</span>}
            </span>
            <Status tone={choice.approved ? 'warn' : 'ok'}>
              {choice.approved ? 'runs without asking' : 'asks you each time'}
            </Status>
            {approve &&
              (choice.approved ? (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Ask me every time: ${what}`}
                  onClick={() => set(false)}
                >
                  Ask me every time
                </button>
              ) : (
                <ConfirmButton
                  busy={busy}
                  label={`Run without asking: ${what}`}
                  keepLabel="Keep asking"
                  consequences={`${grant.clientId} may do this on ${server} without you, until this access ends or you turn it back. You are still asked while another run is open, within 5 minutes of the last run, after a run with an unknown outcome, and when the version changes.`}
                  onConfirm={() => set(true)}
                />
              ))}
          </li>
        );
      })}
    </ul>
  );
}

export function SshPage() {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = session.scopes.includes('ssh:manage');
  const approve = session.scopes.includes('ssh:approve');
  const state = useResource(manage ? () => client.get('GET /ssh') : null, [manage, approve], 30000);
  const change = useChange<{ ok: true }>();
  const busy = change.busy !== null || state.loading || !state.result?.ok;
  const [linked] = useState(() => (typeof location === 'undefined' ? undefined : requestedJob(location.pathname)));
  const [linkedName] = useState(() => (typeof location === 'undefined' ? '' : takeLinkedName(location.search)));
  const submit: Submit = async (label, path, body) => {
    const answer = await change.run(label, () => client.post(path, {}, body));
    if (answer?.ok) state.reload();
    return answer?.ok === true;
  };
  if (!manage) {
    return (
      <>
        <h1>SSH servers</h1>
        <Locked what="SSH" scope="ssh:manage" />
      </>
    );
  }
  return (
    <div class="ssh-page">
      <div class="panel-head">
        <h1>SSH servers</h1>
      </div>
      {change.last && <ChangeOutcome {...change.last} success={() => change.last?.label} />}
      <Resource state={{ ...state, last: undefined }} label="SSH servers" now={now}>
        {(view) => {
          const { runners, grants, jobs } = view;
          const name: Name = (id) => {
            const target = runners
              .filter((r) => r.status !== 'revoked')
              .flatMap((r) => r.targets)
              .find((t) => t.targetId === id);
            return target ? `${target.alias} · ${target.environment}` : id;
          };
          const waiting = jobs.filter((job) => job.status === 'pending_approval');
          const past = jobs.filter((job) => job.status !== 'pending_approval');
          const decided = past.find((job) => job.jobId === linked);
          const request = (job: Job) => (
            <Request
              key={job.jobId}
              job={job}
              name={name}
              busy={busy}
              submit={submit}
              now={now}
              linked={job.jobId === linked}
            />
          );
          const refresh = <RefreshButton onClick={state.reload} busy={state.loading} />;
          const paired = runners.filter((r) => r.status !== 'pending');
          return (
            <>
              {linked && !waiting.some((job) => job.jobId === linked) && (
                <p class="notice notice-warn" role="status">
                  {decided
                    ? `That request is no longer waiting. ${jobOutcome(decided.status)}`
                    : 'That request was not found. It may have expired, or belong to another account.'}
                </p>
              )}
              {waiting.length > 0 && (
                <Panel title="Waiting for you" actions={refresh}>
                  {waiting.map(request)}
                </Panel>
              )}
              <AddServer
                view={view}
                busy={busy}
                submit={submit}
                reload={state.reload}
                now={now}
                linkedName={linkedName}
              />
              {paired.length > 0 && (
                <Panel title="Runners" actions={refresh}>
                  {paired.map((r) => (
                    <Runner key={r.runnerId} runner={r} grants={grants} busy={busy} submit={submit} now={now} />
                  ))}
                </Panel>
              )}
              {grants.length > 0 && (
                <Panel title="App access">
                  <p class="meta">To add to what an app may do, give it access again under its server above.</p>
                  {grants.map((g) => (
                    <div class="ssh-entry" key={g.grantId}>
                      <strong>{name(g.targetId)}</strong> · <code>{g.clientId}</code>
                      <p>
                        {[
                          ...g.actions.map((action) => actionLabel(action, g.services?.join(', '))),
                          ...g.read.map((r) => `read ${r}`),
                          ...g.export.map((r) => `export ${r}`),
                          ...g.write.map((r) => `create in ${r}`),
                          ...(g.replace ?? []).map((r) => `replace in ${r}`),
                        ].join(' · ')}
                      </p>
                      <Unattended grant={g} server={name(g.targetId)} busy={busy} submit={submit} />
                      <div class="actions">
                        <span class="meta">
                          {g.expiresAt > now ? 'Expires' : 'Expired'} <Time value={g.expiresAt} now={now} />
                        </span>

                        <ConfirmButton
                          label={g.expiresAt > now ? 'Revoke access' : 'Remove expired access'}
                          keepLabel="Keep access"
                          busy={busy}
                          consequences="This app loses its access to the server. Work already dispatched may finish."
                          onConfirm={() => void submit('Access revoked', 'POST /ssh/revoke', { grantId: g.grantId })}
                        />
                      </div>
                    </div>
                  ))}
                </Panel>
              )}
              <Panel title="Requests and receipts">
                {past.length === 0 && <p class="meta">Finished requests appear here.</p>}
                {past.map(request)}
              </Panel>
            </>
          );
        }}
      </Resource>
    </div>
  );
}
