import * as z from 'zod/v4';

/** Workspace time is bought in slices of this length. */
export const WORKSPACE_SLICE_MS = 5 * 60_000;

/** The call id of the `n`th slice of an attempt, from 1. The same id is never bought twice. */
export function workspaceSliceId(attemptId: string, n: number): string {
  return `workspace:${attemptId}:${n}`;
}

const ms = z.number().int().nonnegative();
/** How long the containers of one attempt's workspace ran in total, as the sandbox counted it. */
export const WorkspaceMeterSchema = z.object({
  /** A container that still runs is included. */
  usedMs: ms,
  /** The part of `usedMs` that was certainly the platform's failure. */
  platformMs: ms,
  /** The container is gone for good. */
  final: z.boolean(),
  /** False when a container may have run longer than `usedMs` says. */
  complete: z.boolean(),
});
export type WorkspaceMeter = z.infer<typeof WorkspaceMeterSchema>;
