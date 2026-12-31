import type { ConnectionSetupResult } from '@agentkit-mcp/core/console-api';
import { Status } from '../components.js';
import { codeLabel, countOf } from '../format.js';
import { tryPrompt } from '../onboarding.js';

/** What the add that opened this page did, and the next thing to do. */
export function JustAdded({ result }: { result: ConnectionSetupResult }) {
  const { connection, error, catalog, warnings } = result;
  const total = catalog?.total ?? 0;
  const held = catalog?.quarantined ?? 0;
  return (
    <div class={`notice ${error ? 'notice-warn' : 'notice-ok'}`} role="status">
      {error ? (
        <p>
          <Status tone="warn">Added</Status>{' '}
          {error.code === 'auth_required'
            ? `${connection.name} is saved. It needs you to sign in before its tools appear.`
            : `${connection.name} is saved, but it did not answer correctly: ${codeLabel(error.code)}. Check the address, then press Test connection.`}
        </p>
      ) : (
        <p>
          <Status tone="ok">Added</Status> {countOf(total, 'tool')} found
          {held ? `; ${held} ${held === 1 ? 'waits' : 'wait'} for your review` : ''}.
          {total > held ? (
            <>
              {' '}
              Try asking your AI app: <q>{tryPrompt(connection.name)}</q>
            </>
          ) : null}
        </p>
      )}
      {error || (warnings ?? []).length > 0 ? (
        <details>
          <summary>Details</summary>
          {error ? (
            <p class="meta">
              <code>{error.code}</code>: {error.message}
            </p>
          ) : null}
          {(warnings ?? []).map((warning) => (
            <p key={warning} class="meta">
              {warning}
            </p>
          ))}
        </details>
      ) : null}
    </div>
  );
}
