import { CONTRACT_LIMITS, type RepositoryTarget, RepositoryTargetSchema, type RunRequest } from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { canonicalJson } from '../policy/canonical-json.js';
import type { JobPrincipal } from '../tasks/job-store.js';
import { SWARM_CAPABILITIES, SWARM_LIMITS, SWARM_MODEL, SWARM_PRICE_VERSION } from './limits.js';

/** What a caller says about the work. Everything else is a preset. */
const work = {
  goal: z.string().trim().min(1).max(CONTRACT_LIMITS.goalChars).describe('The outcome wanted, in plain language.'),
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(CONTRACT_LIMITS.instructionChars)
    .optional()
    .describe('Details for the agent. Defaults to the goal.'),
  profile: z
    .enum(['research', 'coding'])
    .default('research')
    .describe('research only searches and reads the web; coding works on `repository` in a sandbox.'),
  repository: RepositoryTargetSchema.optional().describe('Required for coding, refused for research.'),
  privacy: z.enum(['standard', 'private']).default('standard'),
  capMicros: z
    .number()
    .int()
    .min(1)
    .max(SWARM_LIMITS.maxCapMicros)
    .default(SWARM_LIMITS.defaultCapMicros)
    .describe('Most the run may cost, in micro-dollars (1000000 = 1 USD).'),
};
const repositoryFits = (input: { profile: string; repository?: unknown }) =>
  (input.profile === 'coding') === (input.repository !== undefined);
const REPOSITORY_ISSUE = {
  path: ['repository'],
  message: 'coding needs a repository and research takes none',
};

export const PreviewInput = z.object(work).strict().refine(repositoryFits, REPOSITORY_ISSUE);
export const StartInput = z
  .object({
    idempotencyKey: z
      .string()
      .regex(/^[\x21-\x7e]{1,128}$/)
      .describe('Your own id for this piece of work. Repeat the same call with it to continue or after a lost answer.'),
    ...work,
  })
  .strict()
  .refine(repositoryFits, REPOSITORY_ISSUE);
export type PreviewInput = z.infer<typeof PreviewInput>;
export type StartInput = z.infer<typeof StartInput>;

/** Exactly what a person approves. Any difference is another set of terms and needs a new approval. */
export interface SwarmTerms {
  goal: string;
  instructions: string;
  profile: RunRequest['profile'];
  capabilities: RunRequest['capabilities'];
  model: RunRequest['model'];
  privacy: RunRequest['privacy'];
  repository: RepositoryTarget | null;
  capMicros: number;
  priceVersion: string;
  maxDurationMs: number;
}

export function termsOf(input: PreviewInput): SwarmTerms {
  return {
    goal: input.goal,
    instructions: input.instructions ?? input.goal,
    profile: input.profile,
    capabilities: [...SWARM_CAPABILITIES[input.profile]],
    model: SWARM_MODEL,
    privacy: input.privacy,
    repository: input.repository ?? null,
    capMicros: input.capMicros,
    priceVersion: SWARM_PRICE_VERSION,
    maxDurationMs: SWARM_LIMITS.runCeilingMs,
  };
}

/** `sha256:<hex>` of the terms, whatever order their fields were given in. */
export async function digestOf(terms: SwarmTerms): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(terms));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The request for approved terms. The person's approval is the run's authority, so it lasts until
 * the deadline; ending it earlier is a cancel, a client revocation or the emergency stop.
 */
export function runRequest(
  terms: SwarmTerms,
  run: { runId: string; principal: JobPrincipal; approvalId: string },
  now: number,
): RunRequest {
  const deadlineAt = now + terms.maxDurationMs;
  return {
    version: 1,
    runId: run.runId,
    principal: run.principal,
    goal: terms.goal,
    profile: terms.profile,
    capabilities: terms.capabilities,
    model: terms.model,
    privacy: terms.privacy,
    assignments: [
      {
        id: 'main',
        title: terms.goal.slice(0, 200),
        instructions: terms.instructions,
        target: terms.repository,
        dependsOn: [],
        checkpoint: null,
      },
    ],
    limits: {
      maxConcurrent: SWARM_LIMITS.maxConcurrentWorkers,
      maxAttempts: SWARM_LIMITS.maxAttempts,
      maxTurns: SWARM_LIMITS.maxTurns,
      attemptLeaseMs: SWARM_LIMITS.attemptLeaseMs,
      stopGraceMs: SWARM_LIMITS.stopGraceMs,
    },
    budget: { capMicros: terms.capMicros, priceVersion: terms.priceVersion, approvalId: run.approvalId },
    authorityUntil: deadlineAt,
    createdAt: now,
    deadlineAt,
    expiresAt: deadlineAt + SWARM_LIMITS.retentionMs,
  };
}
