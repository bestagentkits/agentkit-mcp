import {
  type AttemptRef,
  type Micros,
  type Result,
  type SwarmError,
  WORKSPACE_SLICE_MS,
  WORKSPACE_START_SLICES,
  workspaceProfile,
  workspaceSliceId,
} from '@agentkit-mcp/swarm';
import { SandboxError, type WorkspaceMeter } from '@agentkit-mcp/swarm-sandbox/client';
import { type Env, fundWorkspace } from './env.js';
import type { RunPort } from './run-port.js';

/** Bought before a container starts. */
export const START_AHEAD_MS = WORKSPACE_START_SLICES * WORKSPACE_SLICE_MS;
const TRIES = 3;
const RETRY_MS = 250;

export interface Bought {
  meter: WorkspaceMeter;
  /** Why the run gave less than asked for, and what a new start would still cost. */
  refusal?: { error: SwarmError; needMicros: Micros };
}

const NOTHING_PAID: WorkspaceMeter = {
  paidMs: 0,
  usedMs: 0,
  platformMs: 0,
  startedAt: null,
  seenAt: null,
  final: false,
  complete: true,
};

/**
 * Buys workspace time until `aheadMs` of it are left: reserved in the run first, then given to the sandbox.
 *
 * Nothing about it is remembered here. The sandbox knows what was paid, a slice that was reserved but never
 * reached it is found because the run already knows its id, and paying the same total twice changes
 * nothing. So a repeat after a crash, or a second purchase at the same time, never buys a slice twice.
 */
export async function buyTime(purchase: {
  env: Env;
  run: RunPort;
  ref: AttemptRef;
  /** What one slice costs. */
  price: Micros;
  priceVersion?: string | undefined;
  aheadMs: number;
  /** Whether the agent ended the work, so that the time only serves to save it. */
  ended: boolean;
  /** Called before each reservation with its number. It throws when nothing may be bought any more. */
  asking: (slice: number) => void;
}): Promise<Bought> {
  const { env, run, ref, price, aheadMs, ended, asking } = purchase;
  // Priced workspaces acknowledge the tariff before any hold. If delivery of the first
  // payment is interrupted, cleanup still has a durable zero-use receipt for this attempt.
  const profile = workspaceProfile(purchase.priceVersion);
  let meter = profile
    ? await fundWorkspace(env, ref.attemptId, 0, profile.version)
    : ((await meterOf(env, ref)) ?? NOTHING_PAID);
  if ((profile && profile.sliceMicros !== price) || (meter.paidMs && meter.priceVersion !== profile?.version)) {
    throw new SandboxError('state_conflict', 'The approved rate and workspace meter disagree');
  }
  const { usedMs } = meter;
  const slicesFor = (ms: number) => Math.ceil((usedMs + ms) / WORKSPACE_SLICE_MS);
  const wanted = slicesFor(aheadMs);
  let held = meter.paidMs / WORKSPACE_SLICE_MS;
  let refusal: Bought['refusal'];
  for (; held < wanted; held += 1) {
    asking(held + 1);
    const granted = await reserve(run, ref, { slice: held + 1, price, ended });
    if (granted.ok || granted.error.code === 'state_conflict') continue;
    refusal = { error: granted.error, needMicros: (slicesFor(START_AHEAD_MS) - held) * price };
    break;
  }
  const paidMs = held * WORKSPACE_SLICE_MS;
  if (paidMs > meter.paidMs) {
    const pay = () => fundWorkspace(env, ref.attemptId, paidMs, profile?.version);
    meter = await pay().catch(pay);
  }
  if (paidMs > 0) await settleTime(run, ref, meter);
  return { meter, ...(refusal && { refusal }) };
}

/** What the sandbox counted for this attempt, or null when it has no record. */
export async function meterOf(env: Env, { attemptId }: AttemptRef): Promise<WorkspaceMeter | null> {
  try {
    return await fundWorkspace(env, attemptId, 0);
  } catch (error) {
    if (error instanceof SandboxError && error.error.code === 'not_found') return null;
    throw error;
  }
}

/** Tells the run which slices are used up. Only for its figures: what is missed comes with the last meter. */
export async function settleTime(run: RunPort, ref: AttemptRef, meter: WorkspaceMeter): Promise<void> {
  await run.settleWorkspace(ref, meter).catch(() => {});
}

/** A lost answer is asked for again under the same id, which the run grants only once. */
async function reserve(
  run: RunPort,
  ref: AttemptRef,
  { slice, price, ended }: { slice: number; price: Micros; ended: boolean },
): Promise<Result<object>> {
  const callId = workspaceSliceId(ref.attemptId, slice);
  const call = { callId, kind: 'compute' as const, worstMicros: price, ended };
  for (let tries = 1; ; tries += 1) {
    try {
      return await run.beginCall(ref, call);
    } catch (error) {
      if (tries === TRIES) throw error;
      await scheduler.wait(RETRY_MS);
    }
  }
}
