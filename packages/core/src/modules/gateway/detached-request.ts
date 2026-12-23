import type { ServerContext } from '@modelcontextprotocol/server';
import type { JobProgress } from '../../tasks/job-runner.js';

/**
 * The request a call runs under when no caller is connected: nothing is asked of anyone, and the
 * upstream's progress goes to `report`, when somebody wants it.
 */
export function detachedRequest(signal: AbortSignal, report?: (progress: JobProgress) => void): ServerContext {
  // Justified cast: the invocation path reads only these fields, and treats the rest as absent.
  return {
    mcpReq: {
      signal,
      requestState: () => undefined,
      ...(report ? { _meta: { progressToken: 'background' } } : {}),
      notify: async (notification: { method: string; params?: Record<string, unknown> }) => {
        if (notification.method !== 'notifications/progress' || !report) return;
        const { progress, total, message } = notification.params ?? {};
        if (typeof progress !== 'number') return;
        report({
          progress,
          ...(typeof total === 'number' ? { total } : {}),
          ...(typeof message === 'string' ? { message } : {}),
        });
      },
    },
  } as unknown as ServerContext;
}
