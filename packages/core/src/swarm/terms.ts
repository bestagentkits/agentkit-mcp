import { CONTRACT_LIMITS, type RepositoryTarget, RepositoryTargetSchema, type RunRequest } from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { canonicalJson } from '../policy/canonical-json.js';
import type { JobPrincipal } from '../tasks/job-store.js';
import {
  DEFAULT_RETENTION,
  type RetentionSettings,
  SWARM_CAPABILITIES,
  SWARM_LIMITS,
  SWARM_MODEL,
  SWARM_PRICE_VERSION,
} from './limits.js';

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
  files: z
    .array(z.string().max(64))
    .max(CONTRACT_LIMITS.inputs)
    .refine((ids) => new Set(ids).size === ids.length, 'Each file once')
    .default([])
    .describe('Artifact ids of your uploads for the agent to read.'),
  privacy: z
    .enum(['standard', 'private'])
    .default('standard')
    .describe('private deletes all content soon after the run.'),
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

export interface TermsFile {
  /** The artifact the caller uploaded. */
  id: string;
  name: string;
  mediaType: string;
  bytes: number;
  sha256: string;
}
/** How long each copy lasts, counted from the end of the run. */
export interface TermsRetention {
  /** Goal, results and files in the gateway. For a private run, the time to take the files out. */
  contentMs: number;
  logsMs: number;
  /** The runtime's own record. A private run asks the runtime to delete it at once. */
  runtimeMs: number;
  /** State, cost and approval, without content. */
  recordsMs: number;
}

export function retentionOf(privacy: SwarmTerms['privacy'], settings: RetentionSettings): TermsRetention {
  const contentMs = privacy === 'private' ? settings.exportMs : settings.filesMs;
  return {
    contentMs,
    logsMs: Math.min(contentMs, settings.logsMs),
    runtimeMs: SWARM_LIMITS.retentionMs,
    recordsMs: settings.recordsMs,
  };
}

/** Exactly what a person approves. Any difference is another set of terms and needs a new approval. */
export interface SwarmTerms {
  goal: string;
  instructions: string;
  profile: RunRequest['profile'];
  capabilities: RunRequest['capabilities'];
  model: RunRequest['model'];
  privacy: RunRequest['privacy'];
  /** The files the agent gets. */
  files: TermsFile[];
  retention: TermsRetention;
  repository: RepositoryTarget | null;
  capMicros: number;
  priceVersion: string;
  maxDurationMs: number;
}

export function termsOf(input: PreviewInput, files: TermsFile[], settings: RetentionSettings): SwarmTerms {
  return {
    goal: input.goal,
    instructions: input.instructions ?? input.goal,
    profile: input.profile,
    capabilities: [...SWARM_CAPABILITIES[input.profile]],
    model: SWARM_MODEL,
    privacy: input.privacy,
    files,
    retention: retentionOf(input.privacy, settings),
    repository: input.repository ?? null,
    capMicros: input.capMicros,
    priceVersion: SWARM_PRICE_VERSION,
    maxDurationMs: SWARM_LIMITS.runCeilingMs,
  };
}

/**
 * `sha256:<hex>` of what the caller asked for, whatever order the fields were given in. Files count
 * by id, whose bytes never change, and retention not at all: it is the operator's, and the run keeps
 * the one that was approved. So a repeated call still finds its run after a file or a setting is gone.
 */
export async function digestOf(input: PreviewInput): Promise<string> {
  const { files: _, retention: __, ...asked } = termsOf(input, [], DEFAULT_RETENTION);
  const bytes = new TextEncoder().encode(canonicalJson({ ...asked, files: input.files }));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** An artifact id may start with a character the runtime does not take at the start of an id. */
const INPUT_PREFIX = 'in:';
const inputId = (artifactId: string) => `${INPUT_PREFIX}${artifactId}`;
export const artifactIdOf = (input: { id: string }) => input.id.slice(INPUT_PREFIX.length);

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
    ...(terms.files.length > 0 ? { inputs: terms.files.map((file) => ({ ...file, id: inputId(file.id) })) } : {}),
  };
}
