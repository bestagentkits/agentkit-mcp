import {
  Budget,
  DEFAULT_PROJECTION_LIMITS,
  measureOutput,
  ProjectionError,
  type ProjectionLimits,
  tooComplex,
} from './projection-core.js';
import { evaluateJmesPath, type JmesNode, parseJmesPath } from './projection-jmespath.js';
import { evaluateJsonPath, type JsonPathAst, parseJsonPath } from './projection-jsonpath.js';

/**
 * Bounded projection of a parsed JSON response: a JSONPath subset or a JMESPath subset, parsed once
 * into an AST and evaluated under a work budget.
 *
 * - The expression is refused before it is read past `maxExpressionLength`, and while it is parsed
 *   past `maxExpressionNodes` parts or `maxNesting` levels (`projection_too_complex`). A syntax error
 *   is `invalid_projection` with its position.
 * - Evaluation charges every value it visits, compares or produces against `maxVisits`, refuses to
 *   walk deeper than `maxDepth`, and refuses a result whose JSON serialization passes
 *   `maxOutputBytes` (`projection_too_complex`). Every walk is iterative, so no input exhausts the
 *   stack.
 * - Member lookups read own properties only, and objects the engine builds have no prototype, so a
 *   `__proto__` or `constructor` key is plain data in both directions.
 * - Evaluation is deterministic: the same expression on the same value gives the same result.
 */

export {
  DEFAULT_PROJECTION_LIMITS,
  ProjectionError,
  type ProjectionErrorCode,
  type ProjectionLimit,
  type ProjectionLimits,
} from './projection-core.js';

export const PROJECTION_SYNTAXES = ['jsonpath', 'jmespath'] as const;
export type ProjectionSyntax = (typeof PROJECTION_SYNTAXES)[number];

export interface CompiledProjection {
  readonly syntax: ProjectionSyntax;
  readonly expression: string;
  /**
   * Apply the projection. JSONPath returns the selected nodes as an array (empty when nothing
   * matches); JMESPath returns one value (`null` when nothing matches).
   */
  evaluate(input: unknown): unknown;
}

function resolveLimits(overrides: Partial<ProjectionLimits> | undefined): ProjectionLimits {
  const limits = { ...DEFAULT_PROJECTION_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
  }
  return limits;
}

/** Parse `expression` once; the result can be evaluated on many values, each under a fresh budget. */
export function compileProjection(
  syntax: ProjectionSyntax,
  expression: string,
  overrides?: Partial<ProjectionLimits>,
): CompiledProjection {
  const limits = resolveLimits(overrides);
  if (expression.length > limits.maxExpressionLength) {
    throw tooComplex('expression_length', `Projections are limited to ${limits.maxExpressionLength} characters`);
  }
  if (expression.trim() === '') throw new ProjectionError('invalid_projection', 'The projection is empty', 0);
  let run: (input: unknown, budget: Budget) => unknown;
  if (syntax === 'jsonpath') {
    const ast: JsonPathAst = parseJsonPath(expression, limits);
    run = (input, budget) => evaluateJsonPath(ast, input, budget);
  } else if (syntax === 'jmespath') {
    const ast: JmesNode = parseJmesPath(expression, limits);
    run = (input, budget) => evaluateJmesPath(ast, input, budget);
  } else {
    throw new ProjectionError('invalid_projection', 'Unknown projection syntax', 0);
  }
  return Object.freeze({
    syntax,
    expression,
    evaluate(input: unknown): unknown {
      const budget = new Budget(limits);
      const result = run(input, budget);
      // The result's size is bounded by its own byte cap, not by the evaluation's remaining steps:
      // every byte measured costs at most one step, so a large but legitimate result still passes.
      measureOutput(result, new Budget({ ...limits, maxVisits: Number.MAX_SAFE_INTEGER }));
      return result;
    },
  });
}

/** Compile and apply in one step. */
export function project(
  input: unknown,
  syntax: ProjectionSyntax,
  expression: string,
  overrides?: Partial<ProjectionLimits>,
): unknown {
  return compileProjection(syntax, expression, overrides).evaluate(input);
}

export function isProjectionError(error: unknown): error is ProjectionError {
  return error instanceof ProjectionError;
}
