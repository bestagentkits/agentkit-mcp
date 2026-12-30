import { useState } from 'preact/hooks';

/** Only public registration settings go to GitHub. Discard the current path, OAuth response and fragment. */
export function gitHubAppRegistration(location: string) {
  const { origin, protocol, hostname } = new URL(location);
  if (protocol !== 'https:' && !(protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname))) {
    return null;
  }
  const callback = `${origin}/console/swarm/github`;
  const webhook = `${origin}/webhooks/github/swarm`;
  const form = new URL('https://github.com/settings/apps/new');
  form.search = new URLSearchParams({
    url: origin,
    'callback_urls[]': callback,
    request_oauth_on_install: 'false',
    public: 'false',
    webhook_active: 'true',
    webhook_url: webhook,
    contents: 'write',
    pull_requests: 'write',
    issues: 'read',
    checks: 'read',
    statuses: 'read',
  }).toString();
  return { callback, webhook, registration: form.href };
}

function CopyAddress({ label, address }: { label: string; address: string }) {
  const [message, setMessage] = useState('');
  return (
    <div>
      <p>
        <strong>{label}</strong>
      </p>
      <pre>{address}</pre>
      <div class="actions">
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(address);
              setMessage(`${label} copied.`);
            } catch {
              setMessage('Select the address above and copy it manually.');
            }
          }}
        >
          Copy {label}
        </button>
        <span role="status">{message}</span>
      </div>
    </div>
  );
}

const external = { target: '_blank', rel: 'noopener noreferrer' };

interface SetupProps {
  enabled: boolean;
  /** Set once an account is connected, to install the App on more repositories. */
  installUrl?: string | null | undefined;
  /** The gateway still needs its operator, or the address asked for the steps with `?setup`. */
  setup: boolean;
}

export function GitHubAppSetup({ enabled, installUrl, setup }: SetupProps) {
  const links = typeof window === 'undefined' ? null : gitHubAppRegistration(window.location.origin);
  return (
    <>
      {enabled ? (
        <>
          <p>The repository owner must install the gateway’s GitHub App and select the repositories you can push to.</p>
          <div class="actions">
            {installUrl ? (
              <a class="button" href={installUrl} {...external}>
                Install GitHub App
              </a>
            ) : null}
            <a class="button" href="https://github.com/settings/installations" {...external}>
              Manage repository access
            </a>
            <a href="https://github.com/settings/organizations" {...external}>
              Organization settings
            </a>
          </div>
        </>
      ) : (
        <p>
          GitHub access is off on this gateway. Ask the gateway operator to enable the GitHub App for coding runs. You
          can still run research without GitHub.
        </p>
      )}
      {setup ? (
        <details>
          <summary>Set up the GitHub App as a gateway operator</summary>
          {links ? (
            <>
              <h3>1. Register a separate app for this gateway</h3>
              <p>
                <a class="button" href={links.registration} {...external}>
                  Create a GitHub App
                </a>{' '}
                <a href="https://github.com/settings/apps" {...external}>
                  Edit an existing app
                </a>
              </p>
              <p>
                Choose a unique name. Keep token expiry on, user authorization during installation and device flow off,
                and the setup URL empty. Allow installation on other accounts only if needed.
              </p>
              <CopyAddress label="Callback URL" address={links.callback} />
              <CopyAddress label="Webhook URL" address={links.webhook} />
              <p>
                Use JSON and a random webhook secret of at least 32 characters. Store the same value as{' '}
                <code>SWARM_GITHUB_WEBHOOK_SECRET</code> on the gateway Worker.
              </p>
              <h3>2. Review repository permissions</h3>
              <p>
                Allow read and write for Contents and Pull requests. Allow read access to Issues, Checks, Commit
                statuses and Metadata. Leave Workflows and account permissions off.
              </p>
              <h3>3. Configure the private GitHub Worker</h3>
              <p>
                In{' '}
                <a href="https://dash.cloudflare.com/" {...external}>
                  Cloudflare
                </a>
                , open Workers &amp; Pages and choose the Swarm GitHub Worker for this environment. In Settings →
                Variables and Secrets, add <code>GITHUB_APP_ID</code> and <code>GITHUB_APP_CLIENT_ID</code> as text.
                Save <code>GITHUB_APP_PRIVATE_KEY</code> and <code>GITHUB_APP_CLIENT_SECRET</code> as secrets. Keep
                these credentials out of the console and chat.
              </p>
              <p>
                Redeploy the gateway with GitHub enabled, then refresh this page. In the GitHub App settings, choose
                Install App and select the repositories to share.{' '}
                <a
                  href="https://github.com/bestagentkits/agentkit-mcp/blob/main/apps/swarm-github/README.md#set-up"
                  {...external}
                >
                  View the setup guide
                </a>
              </p>
            </>
          ) : (
            <p>Open the console over HTTPS to generate registration links.</p>
          )}
        </details>
      ) : null}
    </>
  );
}
