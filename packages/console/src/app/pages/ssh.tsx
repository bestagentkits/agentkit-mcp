import { useEffect, useState } from 'preact/hooks';
import { ChangeOutcome, Locked, Panel, RefreshButton, Resource, Status, Time, useNow } from '../components.js';
import { href } from '../router.js';
import { type SshTarget, type SshView, selectedRights, serviceOptions } from '../ssh.js';
import { useChange, useConsole, useResource } from '../state.js';
import { ConfirmButton } from './swarm-parts.js';

type Change = 'POST /ssh/runners' | 'POST /ssh/grants' | 'POST /ssh/revoke' | 'POST /ssh/decide';
type Submit = (label: string, path: Change, body: object) => Promise<boolean>;

function GrantForm({ target, busy, submit }: { target: SshTarget; busy: boolean; submit: Submit }) {
  const [error, setError] = useState('');
  const [services, setServices] = useState<string[] | undefined>(undefined);
  return (
    <details class="ssh-grant">
      <summary>Give an app access</summary>
      <form
        onChange={(event) => {
          setError('');
          setServices(serviceOptions(target, new FormData(event.currentTarget)));
        }}
        onSubmit={async (event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const data = new FormData(form);
          const rights = selectedRights(target, data);
          if (!Object.values(rights).some((items) => items.length)) {
            setError('Choose at least one permission.');
            return;
          }
          if (rights.services?.length === 0) {
            setError('Choose a service allowed for every selected service action.');
            return;
          }
          setError('');
          const ok = await submit('Access granted', 'POST /ssh/grants', {
            ...rights,
            targetId: target.targetId,
            clientId: String(data.get('client')).trim(),
            expiresAt: Date.now() + Number(data.get('hours')) * 3600000,
          });
          if (ok) {
            form.reset();
            setServices(undefined);
          }
        }}
      >
        <label class="field">
          App client ID
          <input name="client" required maxLength={255} disabled={busy} autoComplete="off" spellcheck={false} />
          <span class="meta">Use the OAuth client ID of the app that will connect. Never paste a key or token.</span>
        </label>
        {target.actions.length > 0 && (
          <fieldset>
            <legend>Actions</legend>
            {target.actions.map(({ actionId, services }) => (
              <label key={actionId}>
                <input type="checkbox" name="actions" value={actionId} disabled={busy} /> {actionId}
                {services?.length ? ` · ${services.join(', ')}` : ''}
              </label>
            ))}
          </fieldset>
        )}
        {services && (
          <fieldset>
            <legend>Services for all selected service actions</legend>
            {services.length === 0 && (
              <p class="meta">No service supports all selected actions. Remove an action to continue.</p>
            )}
            {services.map((id) => (
              <label key={id}>
                <input type="checkbox" name="services" value={id} disabled={busy} /> {id}
              </label>
            ))}
          </fieldset>
        )}
        {target.roots.map((root) => (
          <fieldset key={root.rootId}>
            <legend>{root.rootId}</legend>
            {root.read && (
              <label>
                <input type="checkbox" name="read" value={root.rootId} disabled={busy} /> Read text
              </label>
            )}
            {root.read && root.export && (
              <label>
                <input type="checkbox" name="export" value={root.rootId} disabled={busy} /> Export files (includes read)
              </label>
            )}
            {root.write && (
              <label>
                <input type="checkbox" name="write" value={root.rootId} disabled={busy} /> Create files
              </label>
            )}
            {root.backend === 'managed' && root.read && root.write && root.replace && (
              <label>
                <input type="checkbox" name="replace" value={root.rootId} disabled={busy} /> Replace a matching version
                (includes read and create)
              </label>
            )}
          </fieldset>
        ))}
        <label class="field">
          Allow access for
          <select name="hours" disabled={busy}>
            <option value="1">1 hour</option>
            <option value="8">8 hours</option>
            <option value="24">1 day</option>
          </select>
        </label>
        {error && (
          <p class="notice notice-warn" role="alert">
            {error}
          </p>
        )}
        <button class="primary" type="submit" disabled={busy}>
          Grant access to {target.alias}
        </button>
      </form>
    </details>
  );
}

function Runner({
  runner,
  busy,
  submit,
  now,
}: {
  runner: SshView['runners'][number];
  busy: boolean;
  submit: Submit;
  now: number;
}) {
  const { runnerId, status } = runner;
  return (
    <div class="ssh-entry">
      <div class="server-cell">
        <strong>{runner.targets.map((t) => t.alias).join(', ') || 'Runner'}</strong>
        <Status tone={status === 'active' ? 'ok' : status === 'pending' || status === 'suspended' ? 'warn' : 'unknown'}>
          {status}
        </Status>
        {runner.lastSeen && (
          <span class="meta">
            Last contact <Time value={runner.lastSeen} now={now} />
          </span>
        )}
      </div>
      {status === 'suspended' && (
        <p class="notice notice-warn">
          A host key changed. All access grants on this runner were revoked. Verify the host keys through a trusted
          channel, revoke this runner and pair again with a new runner identity.
        </p>
      )}
      <p class="meta">Runner fingerprint · SHA-256</p>
      <code>{runner.key}</code>
      {runner.targets.map((target) => (
        <div class="ssh-target" key={target.targetId}>
          <div>
            <strong>{target.alias}</strong> · {target.environment} · {target.os}
          </div>
          <div class="meta">
            Host key <code>{target.hostKey}</code>
          </div>
          {target.taskDigests && (
            <details>
              <summary>Verify maintenance tasks</summary>
              <p class="meta">Compare each version with the SHA-256 printed on the target before granting access.</p>
              {Object.entries(target.taskDigests).map(([name, digest]) => (
                <div key={name}>
                  <strong>{name}</strong> <code>{digest}</code>
                </div>
              ))}
            </details>
          )}
          {status === 'active' && <GrantForm target={target} busy={busy} submit={submit} />}
        </div>
      ))}
      <div class="actions">
        {status === 'pending' && (
          <ConfirmButton
            label="Activate runner"
            keepLabel="Keep pending"
            busy={busy}
            consequences="Compare the runner fingerprint with the one printed locally and verify each host key independently. Activate only if all match."
            onConfirm={() => void submit('Runner activated', 'POST /ssh/runners', { runnerId, action: 'activate' })}
          />
        )}
        {status !== 'revoked' && (
          <ConfirmButton
            label="Revoke runner"
            keepLabel="Keep runner"
            busy={busy}
            consequences="This stops new work for all servers on this runner. Work already dispatched may finish."
            onConfirm={() => void submit('Runner revoked', 'POST /ssh/runners', { runnerId, action: 'revoke' })}
          />
        )}
      </div>
    </div>
  );
}

function Pair({ reload, busy }: { reload: () => void; busy: boolean }) {
  const { client } = useConsole();
  const mutation = useChange<{ code: string; expiresAt: number }>();
  const value = mutation.last?.result.ok ? mutation.last.result.data : undefined;
  useEffect(() => {
    if (!value) return;
    const timer = window.setTimeout(mutation.clear, Math.max(0, value.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [value, mutation.clear]);
  return (
    <>
      <p>
        Configure your servers and pinned host keys on a runner in your network. Keys stay there. Approved results and
        exported files may travel through this gateway to the agent.
      </p>
      {mutation.last && (
        <ChangeOutcome
          {...mutation.last}
          success={({ code, expiresAt }) => (
            <>
              Run <code>ssh-runner pair config.json</code> on the runner and supply this one-time code privately through
              standard input. Keep it out of chat.
              <div>
                <code>{code}</code>
              </div>
              Valid until {new Date(expiresAt).toLocaleTimeString()}.
              <div class="actions">
                <button
                  type="button"
                  onClick={() => {
                    mutation.clear();
                    reload();
                  }}
                >
                  Hide code and check runner
                </button>
              </div>
            </>
          )}
        />
      )}
      {!value && (
        <button
          type="button"
          class="primary"
          disabled={busy || !!mutation.busy}
          onClick={() => void mutation.run('Pair runner', () => client.post('POST /ssh/pair'))}
        >
          Get pairing code
        </button>
      )}
    </>
  );
}

export function SshPage() {
  const { client, session, capabilities } = useConsole();
  const now = useNow();
  const manage = session.scopes.includes('ssh:manage');
  const approve = session.scopes.includes('ssh:approve');
  const state = useResource(manage ? () => client.get('GET /ssh') : null, [manage, approve], 30000);
  const change = useChange<{ ok: true }>();
  const busy = change.busy !== null || state.loading || !state.result?.ok;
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
        {({ runners, grants, jobs }) => {
          const targetName = (id: string) => {
            const target = runners
              .filter((r) => r.status !== 'revoked')
              .flatMap((r) => r.targets)
              .find((t) => t.targetId === id);
            return target ? `${target.alias} · ${target.environment}` : id;
          };
          const refresh = <RefreshButton onClick={state.reload} busy={state.loading} />;
          return (
            <>
              <Panel title="Runners" actions={refresh}>
                <Pair reload={state.reload} busy={busy} />
                {runners.map((r) => (
                  <Runner key={r.runnerId} runner={r} busy={busy} submit={submit} now={now} />
                ))}
              </Panel>
              {grants.length > 0 && (
                <Panel title="App access">
                  {grants.map((g) => (
                    <div class="ssh-entry" key={g.grantId}>
                      <strong>{targetName(g.targetId)}</strong> · <code>{g.clientId}</code>
                      <p>
                        {[
                          ...g.actions,
                          ...(g.services ?? []).map((id) => `service ${id}`),
                          ...g.read.map((r) => `read ${r}`),
                          ...g.export.map((r) => `export ${r}`),
                          ...g.write.map((r) => `create in ${r}`),
                          ...(g.replace ?? []).map((r) => `replace in ${r}`),
                        ].join(' · ')}
                      </p>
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
                {jobs.length === 0 && <p class="meta">Requests will appear here when an app uses a server.</p>}
                {jobs.map((job) => (
                  <div class="ssh-entry" key={job.jobId}>
                    <div class="server-cell">
                      <strong>{targetName(job.targetId)}</strong> · {job.tool}
                      <Status
                        tone={
                          job.status === 'succeeded' ? 'ok' : job.status === 'pending_approval' ? 'warn' : 'unknown'
                        }
                      >
                        {job.status.replaceAll('_', ' ')}
                      </Status>
                    </div>
                    <p class="meta">
                      <Time value={job.createdAt} now={now} /> · App <code>{job.clientId}</code> · Job{' '}
                      <code>{job.jobId}</code>
                    </p>
                    {job.code === 'version_conflict' && (
                      <p class="notice notice-warn">
                        The file no longer matches the requested version. Read it again before proposing a new change.
                      </p>
                    )}
                    {job.plan && <pre>{JSON.stringify(job.plan, null, 2)}</pre>}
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
                    {job.receipt && (
                      <details>
                        <summary>View receipt</summary>
                        <pre>{JSON.stringify(job.receipt, null, 2)}</pre>
                      </details>
                    )}
                    {job.traceId && capabilities?.observability && session.scopes.includes('observability:read') && (
                      <a href={href(`/observability/traces/${encodeURIComponent(job.traceId)}`)}>
                        View trace if sampled
                      </a>
                    )}
                    {(job.status === 'outcome_unknown' || job.code === 'outcome_unknown') && (
                      <p class="notice notice-warn">
                        Verify the server state before deciding what to do. This request may have run.
                      </p>
                    )}
                    {job.status === 'pending_approval' && approve && (
                      <div class="actions">
                        {job.plan && (
                          <ConfirmButton
                            busy={busy}
                            label="Approve once"
                            keepLabel="Go back"
                            consequences={
                              'Allow ' +
                              job.clientId +
                              ' to run the reviewed request on ' +
                              targetName(job.targetId) +
                              ' once.'
                            }
                            onConfirm={() =>
                              void submit('Request approved', 'POST /ssh/decide', {
                                jobId: job.jobId,
                                decision: 'approve',
                              })
                            }
                          />
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void submit('Request denied', 'POST /ssh/decide', { jobId: job.jobId, decision: 'deny' })
                          }
                        >
                          Deny
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </Panel>
            </>
          );
        }}
      </Resource>
    </div>
  );
}
