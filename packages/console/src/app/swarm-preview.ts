import type { SwarmRunView } from '@agentkit-mcp/core/console-api';

/** How the console words a private preview: pure display logic, no DOM access. */

type Agent = SwarmRunView['assignments'][number];
export type PreviewedAgent = Agent & { preview: NonNullable<Agent['preview']> };
type ClosedReason = Extract<NonNullable<Agent['preview']>, { state: 'closed' }>['reason'];

export const PREVIEW_WARNING =
  'Made by the agent and not reviewed. It may send out what it shows. Do not enter passwords.';
export const PREVIEW_ENDS = 'Closes when the agent finishes or waits.';
export const CLOSE_TABS = 'Close any preview tabs you have open.';
export const PREVIEW_MAY_OPEN = 'May open a private preview for you. Nothing is open now.';

const CLOSED: Record<ClosedReason, string> = {
  stopped: 'The preview was closed.',
  publishing: 'The preview was closed so that the agent can publish its work.',
  work_ended: 'The preview was closed because the agent finished or is waiting.',
  server_ended: 'The preview was closed because the program that served it stopped.',
  time_ended: 'The preview was closed because its time ran out.',
};
export const closedPreviewLabel = (reason: string): string =>
  (CLOSED as Record<string, string | undefined>)[reason] ?? CLOSED.stopped;

export const previewedAgents = (run: SwarmRunView): PreviewedAgent[] =>
  run.assignments.filter((agent): agent is PreviewedAgent => agent.preview !== undefined);

export const isPreviewOpen = (run: SwarmRunView): boolean =>
  !run.finished && run.assignments.some(({ preview }) => preview?.state === 'ready');

/** How often an open run page says that the person is still there. */
export const PREVIEW_KEEP_MS = 4 * 60_000;

/**
 * The address the console may send the new tab to: the entry page of a preview domain and nothing
 * else, so that a wrong answer never moves the person somewhere unexpected.
 */
export function entryAddress(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.startsWith('open.') && !parsed.username ? parsed.href : null;
  } catch {
    return null;
  }
}
