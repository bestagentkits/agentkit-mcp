import { useEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome } from '../components.js';
import { EMPTY_SETUP, type SetupInput, type SshView, setupFiles, setupProblems } from '../ssh.js';
import { useChange, useConsole } from '../state.js';
import { GrantForm, type Submit } from './ssh-grant.js';
import { Runner } from './ssh-runners.js';

const GUIDE = 'https://github.com/bestagentkits/agentkit-mcp/blob/main/apps/ssh-runner/README.md';
const BUILD = `git clone https://github.com/bestagentkits/agentkit-mcp
cd agentkit-mcp/apps/ssh-runner
CGO_ENABLED=0 go build -trimpath -o ssh-runner .
sudo install -d -m 700 -o "$USER" /etc/agentkit
ssh-keygen -t ed25519 -N '' -f /etc/agentkit/operations`;
const FINGERPRINT = `ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub`;

function Code({ label, value }: { label: string; value: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <div class="ssh-code">
      <pre>{value}</pre>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setFeedback('Copied');
          } catch {
            setFeedback('Select the text above and copy it.');
          }
        }}
      >
        Copy {label}
      </button>{' '}
      <span role="status">{feedback}</span>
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
      {mutation.last && (
        <ChangeOutcome
          {...mutation.last}
          success={({ code, expiresAt }) => (
            <>
              Run the pair command, paste this one-time code, press Enter, then Ctrl+D. Keep it out of chat.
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

function Describe({ input, change }: { input: SetupInput; change: (next: Partial<SetupInput>) => void }) {
  const text = (key: 'name' | 'environment' | 'address' | 'hostKey' | 'services', label: string, hint?: string) => (
    <label class="field">
      {label}
      <input
        value={input[key]}
        placeholder={hint}
        autoComplete="off"
        spellcheck={false}
        onInput={(event) => change({ [key]: event.currentTarget.value })}
      />
    </label>
  );
  return (
    <div class="ssh-fields">
      {text('name', 'Server name', 'Checkout')}
      {text('environment', 'Environment', 'production')}
      <label class="field">
        Server system
        <select value={input.os} onChange={(event) => change({ os: event.currentTarget.value as SetupInput['os'] })}>
          <option value="Linux">Linux</option>
          <option value="Windows">Windows</option>
        </select>
      </label>
      {text('address', 'IP address and port', '10.0.0.5:22')}
      {text('hostKey', 'Host key fingerprint', 'SHA256:…')}
      {text('services', 'Services to watch (optional)', 'web, worker')}
      <label>
        <input
          type="checkbox"
          checked={input.restart}
          onChange={(event) => change({ restart: event.currentTarget.checked })}
        />{' '}
        Also offer restarting them (asks you each time)
      </label>
    </div>
  );
}

/** The path from nothing to an app that can look at a server, one numbered step at a time. */
export function AddServer({
  view,
  busy,
  submit,
  reload,
  now,
  linkedName = '',
}: {
  view: SshView;
  busy: boolean;
  submit: Submit;
  reload: () => void;
  now: number;
  /** A server name a chat link carried. It only fills the field; the person still does every step. */
  linkedName?: string;
}) {
  const { session } = useConsole();
  const [open, setOpen] = useState(view.grants.length === 0 || !!linkedName);
  const [input, setInput] = useState(() => ({ ...EMPTY_SETUP, name: linkedName }));
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (linkedName) section.current?.querySelector('input')?.focus();
  }, [linkedName]);
  const gateway = new URL(session.resourceUrl).origin;
  const problems = setupProblems(input);
  const files = problems.length ? undefined : setupFiles(gateway, input);
  const pending = view.runners.filter((r) => r.status === 'pending');
  const ungranted = view.runners
    .filter((r) => r.status === 'active')
    .flatMap((r) => r.targets)
    .filter((t) => !view.grants.some((g) => g.targetId === t.targetId && g.expiresAt > now));
  const windows = input.os === 'Windows';
  return (
    <section class="panel" ref={section}>
      <details class="ssh-setup" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <h2>Add a server</h2>
        </summary>
        <p>
          A small program, the runner, sits in your network and does the SSH work. Your keys and server addresses stay
          with it. Approved results and exported files may travel through this gateway to the app.
        </p>
        <ol class="ssh-steps">
          <li>
            <h3>Get the runner</h3>
            <p class="meta">On a Linux machine in your network that can reach the server. Needs Go 1.26.</p>
            <Code label="commands" value={BUILD} />
          </li>
          <li>
            <h3>Describe your server</h3>
            <p class="meta">
              For the fingerprint, run this on the server’s own console, not over the network. Without that file, use
              ssh_host_rsa_key.pub, then ssh_host_ed25519_key.pub (on Windows they are in %ProgramData%\ssh).
            </p>
            <Code label="fingerprint command" value={FINGERPRINT} />
            <p class="meta">What you type here stays in this browser. It only fills the files below.</p>
            <Describe input={input} change={(next) => setInput((now) => ({ ...now, ...next }))} />
            {!files && (
              <ul class="meta" role="status">
                {problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            )}
            {files && (
              <>
                <p>
                  Save as <code>/etc/agentkit/runner.json</code> on the runner machine, then run{' '}
                  <code>chmod 600 /etc/agentkit/runner.json</code>.
                </p>
                <Code label="runner config" value={files.runner} />
                <p>
                  On the server, create a user named <code>agentkit</code> without admin rights, add{' '}
                  <code>/etc/agentkit/operations.pub</code> from the runner machine to its authorized keys, and install
                  the runner program{windows ? ' (build it with GOOS=windows)' : ''}. Save as{' '}
                  <code>{files.policy}</code>, writable by an administrator only:
                </p>
                <Code label="server policy" value={files.helper} />
                <p>
                  Add to the server’s <code>sshd_config</code> and reload SSH:
                </p>
                <Code label="SSH settings" value={files.sshd} />
                <p class="meta">
                  Restarts, file access and more options: <a href={GUIDE}>runner guide</a>.
                </p>
              </>
            )}
          </li>
          <li>
            <h3>Check and pair</h3>
            <Code label="check command" value="./ssh-runner check /etc/agentkit/runner.json" />
            <Code label="pair command" value="./ssh-runner pair /etc/agentkit/runner.json" />
            <Pair reload={reload} busy={busy} />
          </li>
          <li>
            <h3>Compare the fingerprint, then activate</h3>
            <p class="meta">
              The pair command prints a fingerprint. Activate only if it matches the one here and each host key is the
              one you read on the server.
            </p>
            {pending.length === 0 && (
              <p class="meta">
                A paired runner appears here.{' '}
                <button type="button" onClick={reload}>
                  Check again
                </button>
              </p>
            )}
            {pending.map((runner) => (
              <Runner
                key={runner.runnerId}
                runner={runner}
                grants={view.grants}
                busy={busy}
                submit={submit}
                now={now}
              />
            ))}
          </li>
          <li>
            <h3>Start the runner</h3>
            <p class="meta">Keep it running, for example as a system service.</p>
            <Code label="run command" value="./ssh-runner run /etc/agentkit/runner.json" />
          </li>
          <li>
            <h3>Give your app access</h3>
            {ungranted.length === 0 && <p class="meta">Activated servers without access appear here.</p>}
            {ungranted.map((target) => (
              <div key={target.targetId}>
                <p>
                  <strong>{target.alias}</strong> · {target.environment}
                </p>
                <GrantForm
                  target={target}
                  grants={view.grants.filter((g) => g.targetId === target.targetId)}
                  busy={busy}
                  submit={submit}
                />
              </div>
            ))}
          </li>
        </ol>
      </details>
    </section>
  );
}
