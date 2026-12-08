import * as z from 'zod/v4';
import { CONNECTION_NAME } from '../upstream/connection-model.js';

/**
 * The per-owner Decision Layer configuration: deterministic preferences that order recommendations.
 * Nothing here is natural language and nothing here is security policy: a rule can only move a
 * capability the caller may already use up or down, never add one or hide a policy refusal.
 */

/** Capability kinds the unified discovery and routing cover, in tie-break order. */
export const CAPABILITY_KINDS = ['tool', 'skill', 'resource', 'prompt'] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

/** Recommendations one route answers unless the config or the request asks for fewer. */
export const DEFAULT_MAX_RECOMMENDATIONS = 5;
/** Largest number of recommendations a config or request may ask for. */
export const MAX_RECOMMENDATIONS = 25;
/** Most preference rules one config holds. */
export const MAX_DECISION_RULES = 32;
/** Largest rule weight; each weight point moves a capability by {@link RULE_WEIGHT_STEP}. */
export const MAX_RULE_WEIGHT = 10;
/** Score change per weight point of a matching rule, on the 0..1 relevance scale. */
export const RULE_WEIGHT_STEP = 0.1;

export const CapabilityKindSchema = z.enum(CAPABILITY_KINDS).describe('Capability kind');

/** Tags are lowercase labels the gateway derives per capability (see `Capability.tags`). */
export const CapabilityTag = z
  .string()
  .regex(/^[a-z][a-z0-9:_-]{0,63}$/)
  .describe('A capability tag, e.g. `upstream`, `risk:read` or `approval`');

/** Connection names have the same shape everywhere in the gateway. */
const ConnectionName = z.string().regex(CONNECTION_NAME).describe('Connection (server) name');

export const DecisionRule = z
  .object({
    effect: z.enum(['prefer', 'avoid']).describe('Move matching capabilities up (`prefer`) or down (`avoid`)'),
    kind: CapabilityKindSchema.optional(),
    connection: ConnectionName.optional(),
    tag: CapabilityTag.optional(),
    weight: z
      .number()
      .int()
      .min(1)
      .max(MAX_RULE_WEIGHT)
      .optional()
      .describe(`Strength from 1 to ${MAX_RULE_WEIGHT}; each point moves the score by ${RULE_WEIGHT_STEP}. Default 1`),
  })
  .strict()
  .refine((rule) => rule.kind !== undefined || rule.connection !== undefined || rule.tag !== undefined, {
    message: 'A rule names at least one of kind, connection or tag',
  })
  .describe('A preference: every named matcher must match (kind, connection, tag)');
export type DecisionRule = z.infer<typeof DecisionRule>;

export const DecisionConfig = z
  .object({
    maxRecommendations: z
      .number()
      .int()
      .min(1)
      .max(MAX_RECOMMENDATIONS)
      .describe(`Most recommendations a route answers (1..${MAX_RECOMMENDATIONS})`),
    kinds: z
      .array(CapabilityKindSchema)
      .min(1)
      .max(CAPABILITY_KINDS.length)
      .refine((kinds) => new Set(kinds).size === kinds.length, { message: 'kinds must be unique' })
      .describe('Capability kinds routing recommends; others are never recommended'),
    rules: z.array(DecisionRule).max(MAX_DECISION_RULES).describe('Preference rules, applied in order'),
  })
  .strict()
  .describe('Deterministic routing preferences; never security policy');
export type DecisionConfig = z.infer<typeof DecisionConfig>;

/** What applies while an owner has stored no config. */
export const DEFAULT_DECISION_CONFIG: DecisionConfig = Object.freeze({
  maxRecommendations: DEFAULT_MAX_RECOMMENDATIONS,
  kinds: [...CAPABILITY_KINDS],
  rules: [],
}) as DecisionConfig;

/**
 * A stored config text as a config, or null when it no longer parses (written by a newer version or
 * damaged): the caller falls back to the defaults, which only ever recommend less specifically.
 */
export function parseStoredConfig(text: string): DecisionConfig | null {
  try {
    const parsed = DecisionConfig.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
