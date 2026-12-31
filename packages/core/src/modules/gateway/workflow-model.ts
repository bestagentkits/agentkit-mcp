import * as z from 'zod/v4';
import { scrubCredentialText } from '../../audit/audit.js';
import { TOOL_NAME } from '../../catalog/index.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import { CREDENTIAL_KEY } from './approval-continuation.js';
import { validateArguments } from './schema-validate.js';
import {
  MAX_CONDITION_DEPTH,
  MAX_CONDITION_NODES,
  MAX_PARALLEL_STEPS,
  MAX_REF_INDEX,
  MAX_REF_LENGTH,
  MAX_REF_SEGMENTS,
  MAX_RUN_DEADLINE_MS,
  MAX_STEP_REFS,
  MAX_STEP_RETRIES,
  MAX_STEP_TIMEOUT_MS,
  MAX_TEMPLATE_DEPTH,
  MAX_WORKFLOW_DEFINITION_BYTES,
  MAX_WORKFLOW_DESCRIPTION_CHARS,
  MAX_WORKFLOW_STEPS,
  MIN_RUN_DEADLINE_MS,
  MIN_STEP_TIMEOUT_MS,
} from './workflow-limits.js';

/**
 * Saved gateway workflows (ADR 0030): the definition format, its save-time checks and the small,
 * bounded languages a step uses to read earlier values. Nothing here evaluates code: a reference is
 * a dotted path walked over own properties of plain JSON, and a condition is a tree of fixed
 * comparisons. A workflow only names operations (a connection and one of its catalogued tools); every
 * call it makes goes through the governed invocation path like a direct call.
 */

/** Step ids: short lowercase identifiers, unique within a workflow. */
export const STEP_ID = /^[a-z][a-z0-9_]{0,31}$/;
/** Fields of a step's result a reference may read after `steps.<id>.`. */
export const STEP_RESULT_FIELDS = ['structuredContent', 'content', 'isError'] as const;
/** Comparison operators of a step condition. */
export const CONDITION_OPS = ['eq', 'ne', 'gt', 'lt', 'exists'] as const;

const StepBody = z
  .object({
    id: z.string().max(32).describe('Step id: lowercase letter first, then a-z, 0-9 or "_" (at most 32)'),
    server: z.string().min(1).max(32).optional().describe('Connection name; give this or connectionId'),
    connectionId: z.string().min(1).max(64).optional().describe('Connection id; give this or server'),
    tool: z.string().min(1).max(128).describe('Catalogued tool name of that connection'),
    arguments: z
      .record(z.string(), z.unknown())
      .default({})
      .describe(
        'Argument template: literal JSON, where an object {"$ref": "<path>"} is replaced by the value at the path (inputs.<name>... or steps.<id>.structuredContent|content|isError...); an unresolved reference drops its key',
      ),
    when: z
      .unknown()
      .optional()
      .describe(
        'Optional condition: {op: eq|ne|gt|lt, ref, value} (value a literal or {"$ref"}), {op: exists, ref}, {and: [...]}, {or: [...]} or {not: ...}; false marks the step skipped',
      ),
    fingerprint: z.string().max(80).optional().describe('Pin the tool definition; the step is refused once it changed'),
    timeoutMs: z.number().int().min(MIN_STEP_TIMEOUT_MS).max(MAX_STEP_TIMEOUT_MS).optional(),
    retries: z
      .number()
      .int()
      .min(0)
      .max(MAX_STEP_RETRIES)
      .optional()
      .describe('Automatic retries of a retryable failure; applied only to tools whose risk is read'),
    independent: z
      .boolean()
      .optional()
      .describe(
        'True when the step does not have to wait for the steps before it: while one of them waits for approval, this one still runs, unless it references a step that has not finished',
      ),
  })
  .strict();

const GroupBody = z
  .object({
    parallel: z
      .array(StepBody)
      .min(2)
      .max(MAX_PARALLEL_STEPS)
      .describe('Steps run at the same time; none may reference another of the group'),
  })
  .strict();

/** A saved definition as the management API takes it. */
export const WorkflowBody = z
  .object({
    name: z.string().max(128).describe('Workflow name, following the MCP tool naming rules'),
    description: z.string().max(MAX_WORKFLOW_DESCRIPTION_CHARS).default(''),
    inputs: z
      .record(z.string(), z.unknown())
      .default({ type: 'object', properties: {} })
      .describe('JSON Schema of the run inputs: an object schema whose properties steps may reference'),
    steps: z
      .array(z.union([GroupBody, StepBody]))
      .min(1)
      .max(MAX_WORKFLOW_STEPS),
    deadlineMs: z
      .number()
      .int()
      .min(MIN_RUN_DEADLINE_MS)
      .max(MAX_RUN_DEADLINE_MS)
      .optional()
      .describe('Whole-run deadline'),
  })
  .strict();

/** A full replacement; `revision` refuses it with 409 `conflict` when the workflow changed since. */
export const WorkflowReplaceBody = WorkflowBody.safeExtend({
  revision: z.number().int().min(0).optional().describe('The revision last read'),
}).strict();

export type WorkflowInput = z.infer<typeof WorkflowBody>;
export type WorkflowStep = z.infer<typeof StepBody>;
export type WorkflowEntry = WorkflowStep | { parallel: WorkflowStep[] };

/** The stored part of a definition besides its name and description. */
export interface WorkflowDefinition {
  inputs: Record<string, unknown>;
  steps: WorkflowEntry[];
  deadlineMs?: number;
}

export function isGroup(entry: WorkflowEntry): entry is { parallel: WorkflowStep[] } {
  return 'parallel' in entry;
}

/** The steps of one entry: a single step, or the steps of a parallel group. */
export function entrySteps(entry: WorkflowEntry): WorkflowStep[] {
  return isGroup(entry) ? entry.parallel : [entry];
}

/** Every step of a definition in order. */
export function allSteps(definition: Pick<WorkflowDefinition, 'steps'>): WorkflowStep[] {
  return definition.steps.flatMap(entrySteps);
}

/** A parsed reference path. */
export type RefPath =
  | { root: 'inputs'; name: string; segments: (string | number)[] }
  | { root: 'steps'; step: string; field: (typeof STEP_RESULT_FIELDS)[number]; segments: (string | number)[] };

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]{0,127}/;

/**
 * Parse a reference path: `inputs.<name>` or `steps.<id>.<structuredContent|content|isError>`, then
 * any number (up to {@link MAX_REF_SEGMENTS} in all) of `.<key>` and `[<index>]` segments. Returns
 * a short reason instead when the text is not one.
 */
export function parseRef(text: string): RefPath | { error: string } {
  if (text.length === 0 || text.length > MAX_REF_LENGTH) return { error: `must be 1 to ${MAX_REF_LENGTH} characters` };
  const tokens: (string | number)[] = [];
  let at = 0;
  while (at < text.length) {
    if (tokens.length > MAX_REF_SEGMENTS + 3) return { error: `has more than ${MAX_REF_SEGMENTS} segments` };
    const char = text[at];
    if (tokens.length === 0 || char === '.') {
      const start = tokens.length === 0 ? at : at + 1;
      const name = IDENTIFIER.exec(text.slice(start))?.[0];
      if (!name) return { error: 'has an empty or invalid key' };
      tokens.push(name);
      at = start + name.length;
    } else if (char === '[') {
      const close = text.indexOf(']', at);
      const digits = close < 0 ? '' : text.slice(at + 1, close);
      if (!/^\d{1,4}$/.test(digits) || Number(digits) > MAX_REF_INDEX) {
        return { error: `has an index that is not a whole number up to ${MAX_REF_INDEX}` };
      }
      tokens.push(Number(digits));
      at = close + 1;
    } else {
      return { error: 'is not a dotted path' };
    }
  }
  const [root, second, third, ...rest] = tokens;
  if (root === 'inputs') {
    if (typeof second !== 'string') return { error: 'must name an input after "inputs."' };
    const segments = third === undefined ? [] : [third, ...rest];
    if (segments.length > MAX_REF_SEGMENTS) return { error: `has more than ${MAX_REF_SEGMENTS} segments` };
    return { root, name: second, segments };
  }
  if (root === 'steps') {
    if (typeof second !== 'string' || !STEP_ID.test(second)) return { error: 'must name a step after "steps."' };
    if (typeof third !== 'string' || !(STEP_RESULT_FIELDS as readonly string[]).includes(third)) {
      return { error: `must read ${STEP_RESULT_FIELDS.join(', ')} of the step` };
    }
    if (rest.length > MAX_REF_SEGMENTS) return { error: `has more than ${MAX_REF_SEGMENTS} segments` };
    return { root, step: second, field: third as (typeof STEP_RESULT_FIELDS)[number], segments: rest };
  }
  return { error: 'must start with "inputs." or "steps."' };
}

/** A step's result as later steps read it: never more than the three fields a reference names. */
export interface StepOutput {
  structuredContent?: unknown;
  content?: unknown;
  isError: boolean;
}

/** What references resolve against while a run executes. */
export interface RefScope {
  inputs: Record<string, unknown>;
  /** Completed steps only: a skipped, failed or pending step resolves nothing. */
  outputs: Record<string, StepOutput>;
}

/** Walk own properties of plain JSON only; anything missing is undefined. */
function walk(value: unknown, segments: readonly (string | number)[]): unknown {
  let node = value;
  for (const segment of segments) {
    if (typeof segment === 'number') {
      if (!Array.isArray(node) || segment >= node.length) return undefined;
      node = node[segment];
    } else {
      if (node === null || typeof node !== 'object' || Array.isArray(node) || !Object.hasOwn(node, segment)) {
        return undefined;
      }
      node = (node as Record<string, unknown>)[segment];
    }
  }
  return node;
}

/** The value a (valid) reference names in `scope`, or undefined. */
export function resolveRef(ref: RefPath, scope: RefScope): unknown {
  if (ref.root === 'inputs') {
    if (!Object.hasOwn(scope.inputs, ref.name)) return undefined;
    return walk(scope.inputs[ref.name], ref.segments);
  }
  if (!Object.hasOwn(scope.outputs, ref.step)) return undefined;
  const output = scope.outputs[ref.step] as StepOutput;
  return walk(output[ref.field], ref.segments);
}

/** Whether `node` is a reference object: exactly one own key, `$ref`, holding a string. */
export function isRefNode(node: unknown): node is { $ref: string } {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
  const keys = Object.keys(node);
  return keys.length === 1 && keys[0] === '$ref' && typeof (node as { $ref: unknown }).$ref === 'string';
}

/** Define `key` on `target` as an ordinary own entry (so a key such as `__proto__` stays data). */
function setEntry(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * The step's arguments: the template with each reference replaced by the value it names. An
 * unresolved reference drops its object key (an array element becomes null), so the catalogued input
 * schema, checked by the governed call path, decides whether the call is still valid.
 */
export function resolveTemplate(template: Record<string, unknown>, scope: RefScope): Record<string, unknown> {
  const build = (node: unknown): unknown => {
    if (isRefNode(node)) {
      const ref = parseRef(node.$ref);
      return 'error' in ref ? undefined : resolveRef(ref, scope);
    }
    if (Array.isArray(node)) return node.map((item) => build(item) ?? null);
    if (node === null || typeof node !== 'object') return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      const resolved = build(value);
      if (resolved !== undefined) setEntry(out, key, resolved);
    }
    return out;
  };
  return build(template) as Record<string, unknown>;
}

/** A step condition, as saved. */
export type Condition =
  | { op: 'eq' | 'ne' | 'gt' | 'lt'; ref: string; value: unknown }
  | { op: 'exists'; ref: string }
  | { and: Condition[] }
  | { or: Condition[] }
  | { not: Condition };

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a) === canonicalJson(b);
  } catch {
    return false;
  }
}

/**
 * Evaluate a (checked) condition. Deterministic: `eq` and `ne` compare canonical JSON (an unresolved
 * side is never equal to anything, so `ne` is then true); `gt` and `lt` hold only between two finite
 * numbers or two strings (UTF-16 order); `exists` holds when the reference resolves to any value,
 * null included.
 */
export function evaluateCondition(condition: Condition, scope: RefScope): boolean {
  if ('and' in condition) return condition.and.every((item) => evaluateCondition(item, scope));
  if ('or' in condition) return condition.or.some((item) => evaluateCondition(item, scope));
  if ('not' in condition) return !evaluateCondition(condition.not, scope);
  const parsed = parseRef(condition.ref);
  const left = 'error' in parsed ? undefined : resolveRef(parsed, scope);
  if (condition.op === 'exists') return left !== undefined;
  let right: unknown = condition.value;
  if (isRefNode(right)) {
    const other = parseRef(right.$ref);
    right = 'error' in other ? undefined : resolveRef(other, scope);
  }
  if (condition.op === 'eq') return left !== undefined && right !== undefined && sameJson(left, right);
  if (condition.op === 'ne') return !(left !== undefined && right !== undefined && sameJson(left, right));
  const comparable =
    (typeof left === 'number' && typeof right === 'number' && Number.isFinite(left) && Number.isFinite(right)) ||
    (typeof left === 'string' && typeof right === 'string');
  if (!comparable) return false;
  const [a, b] = [left as number | string, right as number | string];
  return condition.op === 'gt' ? a > b : a < b;
}

/** Why a definition was refused: the API error code and a message naming the JSON path, never a value. */
export interface DefinitionRefusal {
  ok: false;
  code: 'invalid_name' | 'invalid_workflow' | 'credential_in_definition';
  message: string;
}

const refuse = (message: string): DefinitionRefusal => ({ ok: false, code: 'invalid_workflow', message });

/** Check a condition's shape within the node and depth bounds; collect its reference paths. */
function checkCondition(
  raw: unknown,
  path: string,
  refs: { path: string; ref: string }[],
  budget: { nodes: number },
  depth = 0,
): string | null {
  if (--budget.nodes < 0) return `${path}: a condition has more than ${MAX_CONDITION_NODES} nodes`;
  if (depth > MAX_CONDITION_DEPTH) return `${path}: a condition nests deeper than ${MAX_CONDITION_DEPTH} levels`;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return `${path}: a condition must be an object`;
  const node = raw as Record<string, unknown>;
  const keys = Object.keys(node).sort();
  if (keys.length === 1 && (keys[0] === 'and' || keys[0] === 'or')) {
    const items = node[keys[0]];
    if (!Array.isArray(items) || items.length === 0) return `${path}.${keys[0]}: must be a non-empty array`;
    for (const [index, item] of items.entries()) {
      const error = checkCondition(item, `${path}.${keys[0]}[${index}]`, refs, budget, depth + 1);
      if (error) return error;
    }
    return null;
  }
  if (keys.length === 1 && keys[0] === 'not') return checkCondition(node.not, `${path}.not`, refs, budget, depth + 1);
  const op = node.op;
  if (typeof op !== 'string' || !(CONDITION_OPS as readonly string[]).includes(op)) {
    return `${path}.op: must be one of ${CONDITION_OPS.join(', ')} (or use and, or, not)`;
  }
  const expected = op === 'exists' ? ['op', 'ref'] : ['op', 'ref', 'value'];
  if (keys.join(',') !== [...expected].sort().join(',')) {
    return `${path}: an ${op} comparison takes exactly ${expected.join(', ')}`;
  }
  if (typeof node.ref !== 'string') return `${path}.ref: must be a reference path`;
  refs.push({ path: `${path}.ref`, ref: node.ref });
  if (op !== 'exists') {
    const value = node.value;
    if (isRefNode(value)) refs.push({ path: `${path}.value`, ref: value.$ref });
    else if (value !== null && typeof value === 'object') {
      return `${path}.value: must be a string, number, boolean, null or {"$ref": ...}`;
    }
  }
  return null;
}

/** Collect the references of an argument template within the depth bound. */
function templateRefs(node: unknown, path: string, refs: { path: string; ref: string }[], depth = 0): string | null {
  if (depth > MAX_TEMPLATE_DEPTH)
    return `${path}: the argument template nests deeper than ${MAX_TEMPLATE_DEPTH} levels`;
  if (isRefNode(node)) {
    refs.push({ path, ref: node.$ref });
    return null;
  }
  if (node !== null && typeof node === 'object' && Object.hasOwn(node, '$ref')) {
    return `${path}: a reference object takes exactly one key, "$ref", holding a path`;
  }
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      const error = templateRefs(item, `${path}[${index}]`, refs, depth + 1);
      if (error) return error;
    }
  } else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      const error = templateRefs(value, `${path}.${key}`, refs, depth + 1);
      if (error) return error;
    }
  }
  return null;
}

/**
 * Whether `key` names a credential: the approval page's rule, which hides only names that denote one
 * (`api_key`, `password`, `client_secret`, `authorization`, ...). The audit payload rule is broader
 * on purpose (it also hides `author` or `private`), which would refuse ordinary arguments here.
 */
function sensitiveKey(key: string): boolean {
  return CREDENTIAL_KEY.test(key);
}

/** Whether a string carries something credential-shaped (the audit scrubbers would change it). */
function credentialText(text: string): boolean {
  return scrubCredentialText(text, []) !== text;
}

/**
 * The JSON path of the first literal in `node` that looks like a credential, or null. A literal
 * string the audit scrubbers would change (bearer and basic credentials, JWTs, prefixed API keys,
 * URL userinfo or sensitive query values) is one; so is any non-empty string or number under a key
 * the approval page hides (for example `api_key`, `password`, `client_secret`). References are not
 * literals: a secret a run needs comes from the run's inputs, which are never stored.
 */
export function findLiteralCredential(node: unknown, path: string, underSensitiveKey = false): string | null {
  if (isRefNode(node)) return null;
  if (typeof node === 'string') {
    if (credentialText(node)) return path;
    return underSensitiveKey && node.length > 0 ? path : null;
  }
  if (typeof node === 'number') return underSensitiveKey ? path : null;
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      const found = findLiteralCredential(item, `${path}[${index}]`, underSensitiveKey);
      if (found) return found;
    }
    return null;
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (credentialText(key)) return `${path}.<key>`;
      const found = findLiteralCredential(value, `${path}.${key}`, underSensitiveKey || sensitiveKey(key));
      if (found) return found;
    }
  }
  return null;
}

/** Schema keywords whose values are literal values an input may take or show. */
const SCHEMA_LITERALS = new Set(['default', 'const', 'enum', 'examples']);

/**
 * The JSON path of the first credential-looking value in an inputs schema, or null. Any string the
 * audit scrubbers would change is one, wherever it sits; and the literal values of a property named
 * like a credential (`api_key`, `password`, ...), or nested in one, under `default`, `const`, `enum`
 * or `examples` are one whenever non-empty, as an argument literal under such a key is. Property
 * names and the schema's own words (`description`, `title`) are text, not values.
 */
function findSchemaCredential(node: unknown, path: string, sensitive = false): string | null {
  if (typeof node === 'string') return credentialText(node) ? path : null;
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      const found = findSchemaCredential(item, `${path}[${index}]`, sensitive);
      if (found) return found;
    }
    return null;
  }
  if (node === null || typeof node !== 'object') return null;
  for (const [key, value] of Object.entries(node)) {
    const at = `${path}.${key}`;
    let found: string | null;
    if (SCHEMA_LITERALS.has(key)) {
      found = findLiteralCredential(value, at, sensitive);
    } else if (key === 'properties' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      found = null;
      for (const [name, schema] of Object.entries(value)) {
        found = findSchemaCredential(schema, `${at}.${name}`, sensitive || sensitiveKey(name));
        if (found) break;
      }
    } else {
      found = findSchemaCredential(value, at, sensitive);
    }
    if (found) return found;
  }
  return null;
}

/** The last named segment of a reference path (`inputs.auth.password` gives `password`). */
function lastRefName(ref: string): string {
  const names = ref.split(/[.[\]]/).filter((part) => part !== '' && !/^\d+$/.test(part));
  return names.at(-1) ?? '';
}

/**
 * The JSON path of the first credential-looking literal in a (checked) condition, or null: a
 * comparison's `value` is checked like an argument literal, and as one under a credential-named key
 * when its `ref` ends in a credential name (`{"op": "eq", "ref": "inputs.password", "value": ...}`).
 */
function findConditionCredential(node: unknown, path: string): string | null {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return null;
  const condition = node as Record<string, unknown>;
  for (const key of ['and', 'or'] as const) {
    const items = condition[key];
    if (!Array.isArray(items)) continue;
    for (const [index, item] of items.entries()) {
      const found = findConditionCredential(item, `${path}.${key}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if ('not' in condition) return findConditionCredential(condition.not, `${path}.not`);
  if (typeof condition.ref === 'string' && credentialText(condition.ref)) return `${path}.ref`;
  if (!('value' in condition)) return null;
  const sensitive = typeof condition.ref === 'string' && sensitiveKey(lastRefName(condition.ref));
  return findLiteralCredential(condition.value, `${path}.value`, sensitive);
}

/** A definition that passed every save-time check. */
export interface CheckedDefinition {
  ok: true;
  name: string;
  description: string;
  definition: WorkflowDefinition;
}

/**
 * Every save-time check that needs no database: the name follows the MCP tool naming rules; the
 * definition fits {@link MAX_WORKFLOW_DEFINITION_BYTES}; the inputs are an object schema the bounded
 * validator accepts; step ids are valid and unique and each step names exactly one of `server` and
 * `connectionId` and a valid tool name; every reference parses, names a declared input or an earlier
 * step (an unknown step, a step of the same parallel group, a later step or the step itself is
 * refused, so the steps can never form a cycle); conditions are well formed and bounded; and no
 * literal looks like a credential. Messages name JSON paths only, never submitted values.
 */
export function checkDefinition(body: WorkflowInput): CheckedDefinition | DefinitionRefusal {
  if (!TOOL_NAME.test(body.name)) {
    return {
      ok: false,
      code: 'invalid_name',
      message: 'name must be 1 to 128 characters of A-Z, a-z, 0-9, "_", "-", "." or "/" (the MCP tool naming rules)',
    };
  }
  const definition: WorkflowDefinition = {
    inputs: body.inputs,
    steps: body.steps,
    ...(body.deadlineMs === undefined ? {} : { deadlineMs: body.deadlineMs }),
  };
  let size: number;
  try {
    size = new TextEncoder().encode(
      canonicalJson({ ...definition, name: body.name, description: body.description }),
    ).byteLength;
  } catch {
    return refuse('The definition must be plain JSON');
  }
  if (size > MAX_WORKFLOW_DEFINITION_BYTES) {
    return refuse(`The definition exceeds ${MAX_WORKFLOW_DEFINITION_BYTES} bytes`);
  }

  const inputs = body.inputs;
  if (inputs.type !== 'object') {
    return refuse(
      'inputs: must be an object schema, such as {"type":"object","properties":{"city":{"type":"string"}}}',
    );
  }
  const properties = inputs.properties ?? {};
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    return refuse('inputs.properties: must be an object');
  }
  const schemaCheck = validateArguments(inputs, {});
  if (!schemaCheck.ok && schemaCheck.code === 'schema_unsupported') {
    return refuse(`inputs: the schema cannot be checked safely (${schemaCheck.reason})`);
  }
  const inputNames = new Set(Object.keys(properties));

  const steps = allSteps(definition);
  if (steps.length > MAX_WORKFLOW_STEPS) return refuse(`A workflow has at most ${MAX_WORKFLOW_STEPS} steps`);
  const known = new Set<string>();
  for (const [index, step] of steps.entries()) {
    if (!STEP_ID.test(step.id)) {
      return refuse(`step ${index + 1}: id must start with a lowercase letter and use only a-z, 0-9 and "_"`);
    }
    if (known.has(step.id)) return refuse(`steps.${step.id}: step ids must be unique`);
    known.add(step.id);
    if ((step.server === undefined) === (step.connectionId === undefined)) {
      return refuse(`steps.${step.id}: name exactly one of server and connectionId`);
    }
    if (!TOOL_NAME.test(step.tool)) return refuse(`steps.${step.id}.tool: is not a valid tool name`);
  }

  const available = new Set<string>();
  for (const entry of definition.steps) {
    const members = entrySteps(entry);
    for (const step of members) {
      const base = `steps.${step.id}`;
      const refs: { path: string; ref: string }[] = [];
      const templateError = templateRefs(step.arguments, `${base}.arguments`, refs);
      if (templateError) return refuse(templateError);
      if (step.when !== undefined) {
        const conditionError = checkCondition(step.when, `${base}.when`, refs, { nodes: MAX_CONDITION_NODES });
        if (conditionError) return refuse(conditionError);
      }
      if (refs.length > MAX_STEP_REFS) return refuse(`${base}: a step holds at most ${MAX_STEP_REFS} references`);
      for (const { path, ref } of refs) {
        const parsed = parseRef(ref);
        if ('error' in parsed) return refuse(`${path}: the reference ${parsed.error}`);
        if (parsed.root === 'inputs') {
          if (!inputNames.has(parsed.name))
            return refuse(`${path}: references an input inputs.properties does not declare`);
          continue;
        }
        if (!known.has(parsed.step)) return refuse(`${path}: references an unknown step`);
        if (parsed.step === step.id) return refuse(`${path}: a step cannot reference itself (a cycle)`);
        if (!available.has(parsed.step)) {
          return refuse(
            members.some((member) => member.id === parsed.step)
              ? `${path}: steps of one parallel group cannot reference each other`
              : `${path}: references a later step (a forward reference)`,
          );
        }
      }
      const literal = findLiteralCredential(step.arguments, `${base}.arguments`);
      const conditionLiteral = step.when === undefined ? null : findConditionCredential(step.when, `${base}.when`);
      const found = literal ?? conditionLiteral;
      if (found) return credentialRefusal(found);
    }
    for (const step of members) available.add(step.id);
  }
  const elsewhere = (credentialText(body.description) ? 'description' : null) ?? findSchemaCredential(inputs, 'inputs');
  if (elsewhere) return credentialRefusal(elsewhere);
  return { ok: true, name: body.name, description: body.description, definition };
}

function credentialRefusal(path: string): DefinitionRefusal {
  return {
    ok: false,
    code: 'credential_in_definition',
    message: `${path}: the literal value looks like a credential, and workflows never store credentials. Let the connection's stored credential authenticate, or, when a run must supply the value, declare an input for it and pass the value when the workflow runs (run inputs are never saved with the workflow)`,
  };
}

/** The reference paths a definition uses, by the step they read (for keeping only needed outputs). */
export function referencedSteps(definition: Pick<WorkflowDefinition, 'steps'>): Set<string> {
  return new Set(allSteps(definition).flatMap((step) => [...stepReferences(step)]));
}

/** The steps one step reads, in its arguments or its condition. */
export function stepReferences(step: WorkflowStep): Set<string> {
  const used = new Set<string>();
  const refs: { path: string; ref: string }[] = [];
  templateRefs(step.arguments, '', refs);
  if (step.when !== undefined) checkCondition(step.when, '', refs, { nodes: MAX_CONDITION_NODES });
  for (const { ref } of refs) {
    const parsed = parseRef(ref);
    if (!('error' in parsed) && parsed.root === 'steps') used.add(parsed.step);
  }
  return used;
}
