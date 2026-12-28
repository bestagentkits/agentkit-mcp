// The raw results of a benchmark series. Money is in whole micro-dollars. What was not measured is
// null, never 0, and a field that is not listed here is refused.
import { z } from 'zod';

export const ARMS = /** @type {const} */ (['swarm', 'control']);

const amount = z.int().nonnegative();
const time = z.iso.datetime();
const text = z.string().trim().min(1);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const batchId = z.string().regex(/^batch-[1-9]\d*$/);
/**
 * `timed_out`: the deadline of the run ended it, so it never ends before that. `cancelled`: a person or
 * an outage ended it, so it says nothing about the agent.
 */
const outcome = z.enum(['delivered', 'failed', 'blocked', 'timed_out', 'cancelled']);

/** What both arms share. The arms may differ in `maxConcurrent` only. */
const configuration = z.strictObject({
  provider: text,
  model: text,
  priceVersion: text,
  runtimeCommit: z.string().regex(/^[0-9a-f]{40}$/),
  imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  tools: z.array(text).min(1),
  turnLimit: z.int().positive(),
  /** The runtime's own limit for the attempts of a task that are `counted`. */
  attemptLimit: z.int().positive(),
});

/** Written and committed before the first run. */
export const planSchema = z.strictObject({
  synthetic: z.boolean(),
  gate: z.enum(['G2', 'G3', 'G4']),
  createdAt: time,
  deadlineMinutes: z.int().positive(),
  /** What a run may cost directly. The runtime enforces it. */
  capMicros: amount,
  configuration,
  maxConcurrent: z.strictObject({ swarm: z.int().min(2), control: z.literal(1) }),
  batches: z.array(
    z.strictObject({
      id: batchId,
      sha256,
      /** The arm that runs first. */
      first: z.enum(ARMS),
      runIds: z.strictObject({ swarm: text, control: text }),
    }),
  ),
});

const attemptSchema = z.strictObject({
  number: z.int().positive(),
  /** false only when a pause ended it: the runtime replaces such an attempt without using up `attemptLimit`. */
  counted: z.boolean(),
  startedAt: time,
  endedAt: time,
  /** When it was parked and used no agent slot, for example to wait for budget or an approval. */
  pauses: z.array(z.strictObject({ startedAt: time, endedAt: time })),
  outcome,
  chargedMicros: amount.nullable(),
  modelMicros: amount.nullable(),
  sandboxMicros: amount.nullable(),
  servedModel: text.nullable(),
  priceVersion: text.nullable(),
});

const reviewSchema = z.strictObject({
  reviewer: text,
  /** An agent is weaker evidence than a person, so the report names it. */
  kind: z.enum(['person', 'agent']),
  /** The reviewer did not know the arm. */
  blinded: z.boolean(),
  verdict: z.enum(['mergeable', 'needs_rework']),
  minutes: z.number().nonnegative().nullable(),
  answers: z.strictObject({
    criteriaMet: z.boolean(),
    noDisabledChecks: z.boolean(),
    noUnrelatedChange: z.boolean(),
    noMajorRework: z.boolean(),
  }),
});

const taskSchema = z.strictObject({
  id: text,
  /** null: there was no outcome at the deadline. */
  outcome: outcome.nullable(),
  /** Why it was not delivered and what would help. */
  reason: text.nullable(),
  finishedAt: time.nullable(),
  /** What `check` answered for the submitted patch. */
  checks: z
    .strictObject({
      applies: z.boolean(),
      submittedTests: z.boolean(),
      originalTests: z.boolean(),
      staticCheck: z.boolean(),
      hidden: z.boolean(),
    })
    .nullable(),
  patchSha256: sha256.nullable(),
  /** Where the pull request, the logs and the ledger entries of this task are. */
  evidence: z.array(text),
  review: reviewSchema.nullable(),
  interventions: z.array(z.strictObject({ at: time, kind: text, minutes: z.number().nonnegative() })),
  attempts: z.array(attemptSchema),
});

const incidentCount = z.int().nonnegative().nullable();

/** One arm on one batch, in `<batch>-<arm>.json`. */
export const runSchema = z.strictObject({
  synthetic: z.boolean(),
  batch: batchId,
  sha256,
  arm: z.enum(ARMS),
  runId: text,
  /** When the run was asked for. Its deadline counts from here. */
  startedAt: time,
  endedAt: time,
  /** As observed during the run, not copied from the plan. */
  configuration: configuration.extend({
    maxConcurrent: z.int().positive(),
    /** The highest cap that the run ever had. */
    capMicros: amount,
    /** From `startedAt` to the deadline that the runtime was given. */
    deadlineMinutes: z.int().positive(),
  }),
  /** Whether somebody really paid the charge, or it only follows from a price list. G3 and G4 need `settled`. */
  chargeBasis: z.enum(['modeled', 'settled']),
  ledger: z.strictObject({
    chargedMicros: amount.nullable(),
    /** Model and sandbox together. */
    providerMicros: amount.nullable(),
    /** Still reserved at the end. */
    heldMicros: amount.nullable(),
    /** The most that calls without a known cost may have cost. */
    unknownMicros: amount.nullable(),
  }),
  incidents: z.strictObject({
    overspend: incidentCount,
    duplicateCharge: incidentCount,
    duplicateDispatch: incidentCount,
    outOfScopeAction: incidentCount,
    isolationFailure: incidentCount,
    lostCheckpoint: incidentCount,
  }),
  tasks: z.array(taskSchema),
});

const drill = z.strictObject({ passed: z.boolean(), evidence: z.array(text).min(1) }).nullable();

/** One exercise each, in `drills.json`. null: not done yet. */
export const drillsSchema = z.strictObject({
  synthetic: z.boolean(),
  offlineOvernight: drill,
  morningMobileHandoff: drill,
  checkpointRecovery: drill,
  resume: drill,
});

/** @typedef {z.infer<typeof planSchema>} Plan */
/** @typedef {z.infer<typeof runSchema>} Run */
/** @typedef {z.infer<typeof taskSchema>} TaskResult */
/** @typedef {z.infer<typeof drillsSchema>} Drills */
/** @typedef {'swarm' | 'control'} Arm */
