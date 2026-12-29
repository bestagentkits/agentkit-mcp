/**
 * Why a kit serves no skills. An empty kit list never stands alone when a sync step failed: the
 * management API and the skill listing tools name the step and what to do next. Messages carry a
 * kit ID and fixed text only, never an upstream body, token or lease.
 */

/** The sync step that failed, in the order a sync runs them. */
export const KIT_STEPS = ['entitlement', 'lease', 'release', 'skills'] as const;
export type KitStep = (typeof KIT_STEPS)[number];

export const KIT_PROBLEM_REASONS = [
  'refused',
  'not_found',
  'rate_limited',
  'unreachable',
  'unpublished',
  'unavailable',
  'loading',
] as const;
export type KitProblemReason = (typeof KIT_PROBLEM_REASONS)[number];

export interface KitProblem {
  /** Absent when the failure came before any kit was known. */
  kit?: string;
  step: KitStep;
  reason: KitProblemReason;
  message: string;
}

const STEP_TEXT: Record<KitStep, string> = {
  entitlement: 'checking your AgentKit purchases',
  lease: 'getting an entitlement lease',
  release: 'reading the published kit release',
  skills: 'loading the skill files',
};

const LATER = 'Try again in a few minutes.';

const REASON_TEXT: Record<KitProblemReason, string> = {
  refused: 'access was refused. Sign in again with the AgentKit account that owns the kit.',
  not_found: `the kit release was not found. ${LATER}`,
  rate_limited: `there were too many requests. ${LATER}`,
  unreachable: `AgentKit or SkillX could not be reached. ${LATER}`,
  unpublished: 'no skills are published for this gateway yet. Contact AgentKit support if this stays.',
  unavailable: 'no skill could be loaded. Try again later, or contact AgentKit support if this stays.',
  loading: 'this is still running. List your skills again in a moment.',
};

/** "while <step>", as used inside a sentence. */
export function kitStepText(step: KitStep): string {
  return STEP_TEXT[step];
}

export function kitProblem(step: KitStep, reason: KitProblemReason, kit?: string): KitProblem {
  const name = kit
    ? `${kit.replaceAll('-', ' ').replace(/\b[a-z]/g, (letter) => letter.toUpperCase())} Kit`
    : 'AgentKit kit';
  // Before any kit is known the person may own none, so these do not claim that skills are missing.
  const unknown =
    kit === undefined && reason === 'refused'
      ? 'AgentKit refused to check for kit purchases with this sign-in. If you own a kit, sign in again with the AgentKit account that owns it.'
      : kit === undefined && reason === 'loading'
        ? 'AgentKit kit purchases are still being checked. List your skills again in a moment.'
        : undefined;
  return {
    ...(kit ? { kit } : {}),
    step,
    reason,
    message: unknown ?? `${name} skills are missing. While ${STEP_TEXT[step]}, ${REASON_TEXT[reason]}`,
  };
}
