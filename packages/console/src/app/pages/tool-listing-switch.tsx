import type { ToolListingView } from '@agentkit-mcp/core/console-api';
import { ChangeOutcome, Panel, Resource, useNow } from '../components.js';
import { useChange, useConsole, useResource } from '../state.js';

/**
 * The "show all tools" switch (ADR 0091). It changes only which tools an assistant is listed, never
 * what it may do or what waits for approval.
 */
export function ToolListingPanel() {
  const { client } = useConsole();
  const now = useNow();
  const listing = useResource(() => client.get('GET /tool-listing', {}), []);
  const change = useChange<ToolListingView>();
  const set = async (showAll: boolean) => {
    const result = await change.run('Show all tools', () => client.put('PUT /tool-listing', {}, { showAll }));
    if (result?.ok) listing.reload();
  };
  return (
    <Panel title="Assistant tools" id="assistant-tools">
      {change.last && (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={() => 'Saved. Start a new chat, or reconnect your assistant, to see the change.'}
        />
      )}
      <Resource state={listing} now={now} label="your tool list setting">
        {({ showAll }) => (
          <>
            <p>
              <label class="permission-line">
                <input
                  type="checkbox"
                  role="switch"
                  class="switch"
                  checked={showAll}
                  aria-checked={showAll}
                  disabled={change.busy !== null}
                  onChange={() => set(!showAll)}
                />
                <strong>Show all tools</strong>
              </label>
            </p>
            <p class="meta">
              Off, your assistant sees a few core tools and uses them to find and run all the others, so chats start
              lighter and it picks the right one more easily. Either way, what it may do and what waits for your
              approval stay the same.
            </p>
          </>
        )}
      </Resource>
    </Panel>
  );
}
