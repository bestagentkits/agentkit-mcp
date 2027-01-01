import { holds } from '../format.js';
import { Icon } from '../icons.js';
import { href } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { ClientSetup } from './client-setup.js';
import { readLibrary } from './skill-library.js';

export function WorkspaceSummary({
  generation,
  connected,
  pending,
  clientSetup,
}: {
  generation: number;
  connected: string | undefined;
  pending: string | undefined;
  /** Whether to offer the AI app setup here: the first-run card above already does while it shows. */
  clientSetup: boolean;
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
    manage ? () => client.get('GET /tools', {}, { kind: 'mcp', state: 'active', limit: 25 }) : null,
    [manage, generation],
    60000,
  );
  const skills = library.result?.ok ? library.result.data : undefined;
  const off = library.result && !library.result.ok && library.result.code === 'skill_library_unavailable';
  const accounts = usage.result?.ok ? usage.result.data : undefined;
  const tools = catalog.result?.ok ? catalog.result.data : undefined;
  const active = tools?.items.filter((t) => t.enabled && t.connectionEnabled).length;
  const enabled = skills?.filter((s) => s.enabled).length;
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
            <p class="notice">Personal skills are not turned on for this gateway.</p>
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
          This sign-in can only look. To install skills or add servers, sign out and sign in again with permission to
          manage them.
        </p>
      )}
      <div class="workspace-totals">
        {manage && !off && (
          <a href={href('/skills/library')}>
            Your skills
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
      {clientSetup && (
        <details class="setup-guide">
          <summary>Connect an AI app</summary>
          <ClientSetup />
        </details>
      )}
    </>
  );
}
