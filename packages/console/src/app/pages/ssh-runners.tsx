import { Status, Time } from '../components.js';
import type { SshView } from '../ssh.js';
import { GrantForm, type Submit } from './ssh-grant.js';
import { ConfirmButton } from './swarm-parts.js';

export function Runner({
  runner,
  grants,
  busy,
  submit,
  now,
}: {
  runner: SshView['runners'][number];
  grants: SshView['grants'];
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
          {status === 'active' && (
            <details>
              <summary>Give an app access</summary>
              <GrantForm
                target={target}
                grants={grants.filter((grant) => grant.targetId === target.targetId)}
                busy={busy}
                submit={submit}
              />
            </details>
          )}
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
