import { describeIssues } from '@agentkit-mcp/swarm';
import type * as z from 'zod/v4';
import { type Delivered, Failure, failed } from './protocol.js';

export function checked<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Failure('invalid_request', describeIssues(parsed.error));
  return parsed.data;
}

/**
 * Only messages written in this Worker leave it; anything unexpected could quote repository content.
 * `patch` says whether there is a saved patch that a failure could point to.
 */
export async function answer<T extends object>(work: () => Promise<T>, patch = true): Promise<Delivered<T>> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    if (error instanceof Failure) {
      return { ...failed(error.reason, error.message, error.retryAt, patch), branch: error.branch };
    }
    console.warn('unexpected failure', error instanceof Error ? error.name : typeof error);
    return failed('unavailable', undefined, null, patch);
  }
}
