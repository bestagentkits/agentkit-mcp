import { holds } from '../format.js';
import { Icon } from '../icons.js';
import { href } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { ClientSetup } from './client-setup.js';
import { readLibrary } from './skill-library.js';

export function WorkspaceSummary({
  generation,
  connected,
  verified,
  pending,
}: {
  generation: number;
  connected: string | undefined;
  verified: boolean;
  pending: string | undefined;
}) {
  const { session, capabilities, client } = useConsole();
  const manage = holds(session.scopes, 'mcp:manage');
  const subscriptions =
    holds(session.scopes, 'subscriptions:manage') &&
    capabilities?.auth.scopesSupported.includes('subscriptions:manage');
  const library = useResource(manage ? () => readLibrary(client) : null, [manage, generation], 60000);
  const usage = useResource(
    subscriptions ? () => client.get('GET /subscriptions/owner/usage', {}, { limit: 10 }) : null,
    [subscriptions, generation],
    60000,
  );
  const catalog = useResource(
    manage ? () => client.get('GET /tools', {}, { state: 'active', limit: 25 }) : null,
    [manage, generation],
    60000,
  );
  const skills = library.result?.ok ? library.result.data : undefined;
  const off = library.result && !library.result.ok && library.result.code === 'skill_library_unavailable';
  const accounts = usage.result?.ok ? usage.result.data : undefined;
  const tools = catalog.result?.ok ? catalog.result.data : undefined;
  const active = tools?.items.filter((t) => t.enabled && t.connectionEnabled).length;
  const enabled = skills?.filter((s) => s.enabled).length;
  const complete = verified && (off || Boolean(enabled));
  return (
    <>
      <div class="gateway-intro">
        <section>
          <div class="market-meta">
            <Icon name="library" />
            Skills over MCP
          </div>
          <h2>Install once, use everywhere.</h2>
          <p>Give your AI clients the same set of skills.</p>
          {off ? (
            <p class="notice">Personal skills are off. The operator can enable SKILL_LIBRARY_ENABLED.</p>
          ) : manage ? (
            <a class="button-primary" href={href('/skills/store')}>
              Browse Skills
            </a>
          ) : null}
        </section>
        <section>
          <div class="market-meta">
            <Icon name="connections" />
            MCP over MCP
          </div>
          <h2>Connect once, use everywhere.</h2>
          <p>Bring your servers together behind one endpoint.</p>
          {manage && (
            <a class="button" href={href('/discover')}>
              Connect MCP Server
            </a>
          )}
        </section>
      </div>
      {!manage && (
        <p class="notice">
          Sign out and sign in with mcp:manage to install skills or connect servers. Keep invocation in your AI client.
        </p>
      )}
      <div class="workspace-totals">
        {manage && !off && (
          <a href={href('/skills/library')}>
            My Skills
            <strong>
              {skills
                ? `${enabled} enabled · ${skills.length} installed`
                : library.loading
                  ? 'Loading…'
                  : 'Unavailable'}
            </strong>
          </a>
        )}
        {manage && (
          <a href={href('/connections')}>
            Connected servers<strong>{connected ?? 'Checking…'}</strong>
          </a>
        )}
        {manage && (
          <a href={href('/tools', { state: 'active' })}>
            Enabled tools
            <strong>
              {tools
                ? `${active}${tools.nextOffset !== null ? ' on first page' : ''}`
                : catalog.loading
                  ? 'Loading…'
                  : 'Unavailable'}
            </strong>
          </a>
        )}
        {manage && (
          <a href={href('/approvals')}>
            Pending approvals<strong>{pending ?? 'Checking…'}</strong>
          </a>
        )}
        {subscriptions && (
          <a href={href('/subscriptions')}>
            Accounts
            <strong>
              {accounts
                ? `${accounts.accounts.length}${accounts.nextOffset !== null ? '+' : ''}`
                : usage.loading
                  ? 'Loading…'
                  : 'Unavailable'}
            </strong>
          </a>
        )}
      </div>
      <details class="setup-guide" open={!complete && manage} key={complete ? 'ready' : 'guide'}>
        <summary>{complete ? 'Client configuration' : 'Connect your AI client'}</summary>
        <ClientSetup />
        {manage && (
          <ol>
            {!off && (
              <li>
                {enabled ? (
                  'A skill is enabled.'
                ) : (
                  <a href={href('/skills/store')}>Install your first skill or enable one in My Skills.</a>
                )}
              </li>
            )}
            <li>
              {verified ? (
                'Server and catalog checks passed.'
              ) : (
                <a href={href('/discover')}>Connect your first MCP server and test it.</a>
              )}
            </li>
            <li>
              Verify in your client. Ask “List my skills and connected servers” and check for the items you added.
              Refresh the client’s tools or reconnect if needed.
            </li>
          </ol>
        )}
      </details>
    </>
  );
}
