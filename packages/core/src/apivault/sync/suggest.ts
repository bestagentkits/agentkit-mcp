import type { HttpMethod, OperationInput, ParameterLocation } from '../model.js';
import { OPERATION_NAME } from '../model.js';
import type { Observation } from './evidence-log.js';
import {
  INFER_LIMITS,
  type JsonSchema,
  MAX_MERGED_SAMPLES,
  mergeAll,
  mergeBudget,
  mergeSchema,
  mergeStart,
  typeAccepted,
  typesOf,
  widened,
} from './infer-schema.js';

/**
 * Suggested fixes of a REST collection (ADR 0045), computed without a model from evidence: the
 * observations of a sanitized HAR or network log, or call history (metadata, and with the owner's
 * opt-in the redacted payloads). Each suggestion names an operation, where, what kind of change, and
 * how many observations support it (`evidence.count` of `evidence.of`); only a suggestion seen at
 * least `minEvidence` times is made. A suggestion that a definition can express carries a fix, folded
 * into the proposal's operations; the rest (an undeclared status code, an inferred response schema,
 * which operations do not store) are informational. Nothing here touches storage.
 */

export const SUGGESTION_KINDS = [
  'operation_undeclared',
  'parameter_undeclared',
  'parameter_type_changed',
  'parameter_now_required',
  'body_undeclared',
  'body_property_undeclared',
  'body_type_changed',
  'status_undeclared',
  'response_schema',
  'client_errors',
] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

export const SUGGEST_LIMITS = {
  /** Suggestions one proposal holds; the rest are counted. */
  maxSuggestions: 200,
  /** New operations one log may suggest. */
  maxNewOperations: 50,
  defaultMinEvidence: 2,
  maxMinEvidence: 1000,
} as const;

export interface Suggestion {
  kind: SuggestionKind;
  operation: string;
  /** A parameter name, `body`, `body.<property>`, a status code or a method and path; never a value. */
  at: string;
  message: string;
  evidence: { count: number; of: number; from: 'log' | 'history' };
  /** Whether the proposal's operations carry this fix; informational suggestions never do. */
  fix: boolean;
  /** Types-only schema, for an inferred response or a new property or parameter. */
  schema?: JsonSchema;
  /** HTTP statuses seen, with their counts. */
  statuses?: Record<string, number>;
}

/** One call as the suggestions read it, whatever its source; never holds a value. */
export interface Sample {
  operation: string | null;
  method: HttpMethod;
  /** For a request no operation matched: the path below the environment, `{param}` for a removed segment. */
  path: string | null;
  /** Arguments sent, by parameter name, with their observed type; `in` when known. */
  params: Record<string, { in: ParameterLocation | null; type: string; fromText: boolean }>;
  body: JsonSchema | null;
  status: number | null;
  responseBody: JsonSchema | null;
}

/** Aggregated history metadata of one operation: how many calls ended how. */
export interface StatusCount {
  operation: string;
  status: number | null;
  outcome: string;
  count: number;
}

export interface SuggestResult {
  suggestions: Suggestion[];
  total: number;
  /** The collection's operations with every fix folded in, then the new ones; unchanged ones as given. */
  operations: OperationInput[];
  /** Names of the operations a fix changes or adds. */
  changed: string[];
  /** Where an inferred schema was cut to fit its bounds (operation and part), at most 100. */
  truncated: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

const success = (status: number | null) => status !== null && status >= 200 && status < 300;
const refusedInput = (status: number | null) => status === 400 || status === 422;
/** Statuses that say something about the caller's grant or rate, never about the definition. */
const IGNORED_STATUSES = new Set([401, 403, 407, 429]);

function templateSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '');
}

/** The operation a sample's method and path match, with the values of its path parameters typed. */
export function matchOperation(
  operations: readonly OperationInput[],
  method: HttpMethod,
  path: string,
): { operation: OperationInput; pathParams: Record<string, string> } | null {
  const actual = templateSegments(path);
  for (const operation of operations) {
    if (operation.method !== method) continue;
    const template = templateSegments(operation.path);
    if (template.length !== actual.length) continue;
    const pathParams: Record<string, string> = {};
    let ok = true;
    for (let index = 0; index < template.length; index++) {
      const expected = template[index] as string;
      const seen = actual[index] as string;
      const variable = /^\{([^{}]+)\}$/.exec(expected);
      if (variable) {
        if (seen === '{param}') setOwn(pathParams, variable[1] as string, 'string');
        else setOwn(pathParams, variable[1] as string, /^-?\d{1,16}$/.test(seen) ? 'integer' : 'string');
        continue;
      }
      let decoded = seen;
      try {
        decoded = decodeURIComponent(seen);
      } catch {
        // Compared as written.
      }
      if (decoded !== expected) {
        ok = false;
        break;
      }
    }
    if (ok) return { operation, pathParams };
  }
  return null;
}

/** Samples of the observations of a sanitized log, matched to the operations. */
export function samplesOfLog(operations: readonly OperationInput[], observations: readonly Observation[]): Sample[] {
  return observations.map((observation) => {
    const matched = matchOperation(operations, observation.method, observation.path);
    const params: Sample['params'] = {};
    for (const [name, type] of Object.entries(observation.query))
      setOwn(params, name, { in: 'query', type, fromText: true });
    for (const [name, type] of Object.entries(matched?.pathParams ?? {})) {
      setOwn(params, name, { in: 'path', type, fromText: true });
    }
    return {
      operation: matched?.operation.name ?? null,
      method: observation.method,
      path: matched ? null : observation.path,
      params,
      body: observation.requestBody,
      status: observation.status,
      responseBody: observation.responseBody,
    };
  });
}

const typeOfSchema = (schema: JsonSchema): string => {
  const types = typesOf(schema);
  return types.length === 1 ? (types[0] as string) : 'string';
};

/** A copy of an operation input that a fix may change. */
function clone(operation: OperationInput): OperationInput {
  return JSON.parse(JSON.stringify(operation)) as OperationInput;
}

function bodyProperties(operation: OperationInput): Record<string, JsonSchema> | null {
  const schema = operation.body?.schema;
  if (!schema || !isRecord(schema)) return null;
  if (!typesOf(schema).includes('object') && schema.type !== undefined) return null;
  return isRecord(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : {};
}

/** The name of a new operation for a method and path: `get_orders_id`, unique among `taken`. */
function newName(method: HttpMethod, path: string, taken: Set<string>): string {
  const words = templateSegments(path)
    .map((segment) =>
      segment
        .replace(/^\{(.*)\}$/, '$1')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_'),
    )
    .filter((word) => word !== '' && word !== '_');
  let base = [method.toLowerCase(), ...words].join('_').replace(/_+/g, '_').replace(/_$/, '').slice(0, 58);
  if (!OPERATION_NAME.test(base)) base = `${method.toLowerCase()}_operation`;
  let name = base;
  for (let suffix = 2; taken.has(name); suffix++) name = `${base}_${suffix}`;
  taken.add(name);
  return name;
}

/**
 * Whether a literal path segment reads as a value rather than a name: digits, a UUID, a hex id of 16
 * or more characters, or a random-looking token of 8 or more letters and digits (mixed case with a
 * digit, or at least 3 digits and 3 letters interleaved). A share token or a short key is never kept
 * literally in the path of a proposed operation.
 */
export function valueSegment(segment: string): boolean {
  if (/^\d{1,19}$/.test(segment)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true;
  for (const run of segment.match(/[0-9a-fA-F]{16,}/g) ?? []) if (/\d/.test(run)) return true;
  for (const run of segment.match(/[A-Za-z0-9]{8,}/g) ?? []) {
    const digits = (run.match(/\d/g) ?? []).length;
    if (digits === 0) continue;
    if (/[a-z]/.test(run) && /[A-Z]/.test(run)) return true;
    // Letters and at least 3 digits, the digits not all at one end (`v20240101`, `ipv6` stay names).
    if (digits >= 3 && run.length - digits >= 3 && !/^[A-Za-z]+\d+$/.test(run) && !/^\d+[A-Za-z]+$/.test(run)) {
      return true;
    }
  }
  return false;
}

/** A literal path generalized: values ({@link valueSegment}) and removed segments become path parameters. */
function generalize(path: string): { template: string; parameters: string[] } {
  const parameters: string[] = [];
  const segments = templateSegments(path).map((segment) => {
    if (segment === '{param}' || valueSegment(segment)) {
      const name = parameters.length === 0 ? 'id' : `id${parameters.length + 1}`;
      parameters.push(name);
      return `{${name}}`;
    }
    return /^[A-Za-z0-9._~-]{1,100}$/.test(segment) ? segment : null;
  });
  if (segments.some((segment) => segment === null)) return { template: '', parameters: [] };
  return { template: `/${segments.join('/')}`, parameters };
}

/** Count one key's observations. */
class Tally {
  readonly counts = new Map<string, number>();
  add(key: string, by = 1): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + by);
  }
  get(key: string): number {
    return this.counts.get(key) ?? 0;
  }
}

/**
 * The suggestions for `operations` from `samples` (a log's or history payloads') and `statuses`
 * (history metadata), each made only with at least `minEvidence` observations.
 */
export function suggest(
  operations: readonly OperationInput[],
  input: {
    samples: readonly Sample[];
    statuses?: readonly StatusCount[];
    from: 'log' | 'history';
    minEvidence: number;
  },
): SuggestResult {
  const { samples, from, minEvidence } = input;
  const truncated = new Set<string>();
  let where = '';
  // One budget for every merge of this evidence: distinct shapes cannot make the merges quadratic.
  const budget = mergeBudget(() => {
    if (truncated.size < 100) truncated.add(where);
  });
  const out: Suggestion[] = [];
  let total = 0;
  const add = (suggestion: Suggestion) => {
    total++;
    if (out.length < SUGGEST_LIMITS.maxSuggestions) out.push(suggestion);
  };
  const fixed = new Map<string, OperationInput>();
  const editable = (operation: OperationInput) => {
    let copy = fixed.get(operation.name);
    if (!copy) {
      copy = clone(operation);
      fixed.set(operation.name, copy);
    }
    return copy;
  };
  const byOperation = new Map<string, Sample[]>();
  for (const sample of samples) {
    if (sample.operation === null) continue;
    const list = byOperation.get(sample.operation) ?? [];
    list.push(sample);
    byOperation.set(sample.operation, list);
  }

  for (const operation of operations) {
    const list = byOperation.get(operation.name) ?? [];
    const of = list.length;
    if (of === 0) continue;
    const declared = new Map((operation.parameters ?? []).map((parameter) => [parameter.name, parameter]));
    const fixedQuery = new Set(Object.keys(operation.query ?? {}));
    const undeclared = new Map<string, { count: number; type: string | null }>();
    const mismatched = new Map<string, { count: number; type: string }>();
    for (const sample of list) {
      for (const [name, seen] of Object.entries(sample.params)) {
        const parameter = declared.get(name);
        if (!parameter) {
          if (seen.in !== 'query' || fixedQuery.has(name)) continue;
          const entry = undeclared.get(name) ?? { count: 0, type: null };
          entry.count++;
          entry.type = entry.type === null || entry.type === seen.type ? seen.type : 'string';
          undeclared.set(name, entry);
          continue;
        }
        if (!typeAccepted(parameter.schema ?? {}, seen.type, seen.fromText)) {
          const entry = mismatched.get(name) ?? { count: 0, type: seen.type };
          entry.count++;
          mismatched.set(name, entry);
        }
      }
    }
    for (const [name, entry] of undeclared) {
      if (entry.count < minEvidence) continue;
      const type = entry.type ?? 'string';
      const copy = editable(operation);
      copy.parameters = [...(copy.parameters ?? []), { name, in: 'query', required: false, schema: { type } }];
      add({
        kind: 'parameter_undeclared',
        operation: operation.name,
        at: name,
        message: `Calls send the query parameter "${name}", which the operation does not declare; add it as optional`,
        evidence: { count: entry.count, of, from },
        fix: true,
        schema: { type },
      });
    }
    for (const [name, entry] of mismatched) {
      if (entry.count < minEvidence) continue;
      const parameter = declared.get(name);
      if (!parameter) continue;
      const copy = editable(operation);
      copy.parameters = (copy.parameters ?? []).map((candidate) =>
        candidate.name === name ? { ...candidate, schema: widened(candidate.schema ?? {}, entry.type) } : candidate,
      );
      add({
        kind: 'parameter_type_changed',
        operation: operation.name,
        at: name,
        message: `"${name}" was sent as ${entry.type}, which its declared type refuses; widen the type`,
        evidence: { count: entry.count, of, from },
        fix: true,
      });
    }
    // A declared optional parameter the API refuses calls without: absent from refused calls, present in
    // every successful one.
    const succeeded = list.filter((sample) => success(sample.status));
    const refused = list.filter((sample) => refusedInput(sample.status));
    for (const parameter of operation.parameters ?? []) {
      if (parameter.required || parameter.in === 'path') continue;
      const missing = refused.filter((sample) => !(parameter.name in sample.params)).length;
      if (missing < minEvidence || succeeded.length === 0) continue;
      if (!succeeded.every((sample) => parameter.name in sample.params)) continue;
      const copy = editable(operation);
      copy.parameters = (copy.parameters ?? []).map((candidate) =>
        candidate.name === parameter.name ? { ...candidate, required: true } : candidate,
      );
      add({
        kind: 'parameter_now_required',
        operation: operation.name,
        at: parameter.name,
        message: `The API refused ${missing} call(s) without "${parameter.name}" (HTTP 400/422) and accepted every call with it; mark it required`,
        evidence: { count: missing, of, from },
        fix: true,
      });
    }
    // The JSON request body.
    const bodies = list.filter((sample) => sample.body !== null).map((sample) => sample.body as JsonSchema);
    const properties = bodyProperties(operation);
    where = `${operation.name}.body`;
    if (bodies.length >= minEvidence && !operation.body && operation.method !== 'GET' && operation.method !== 'HEAD') {
      const schema = mergeAll(bodies, budget);
      const copy = editable(operation);
      copy.body = { required: false, schema };
      add({
        kind: 'body_undeclared',
        operation: operation.name,
        at: 'body',
        message: 'Calls send a JSON body the operation does not declare; add it (types only)',
        evidence: { count: bodies.length, of, from },
        fix: true,
        schema,
      });
    } else if (properties && bodies.length > 0) {
      const newProperty = new Map<string, { count: number; schema: JsonSchema }>();
      const changed = new Map<string, { count: number; type: string }>();
      for (const schema of bodies) {
        const seen = isRecord(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : {};
        for (const [name, property] of Object.entries(seen)) {
          const known = Object.hasOwn(properties, name) ? properties[name] : undefined;
          if (!known) {
            const entry = newProperty.get(name);
            if (entry) {
              entry.count++;
              if (entry.count <= MAX_MERGED_SAMPLES) entry.schema = mergeSchema(entry.schema, property, budget);
            } else {
              newProperty.set(name, { count: 1, schema: mergeStart(property) });
            }
            continue;
          }
          const type = typeOfSchema(property);
          if (!typeAccepted(known, type, false)) {
            const entry = changed.get(name) ?? { count: 0, type };
            entry.count++;
            changed.set(name, entry);
          }
        }
      }
      const additional = isRecord(operation.body?.schema) ? operation.body?.schema.additionalProperties : undefined;
      let declared = Object.keys(properties).length;
      for (const [name, entry] of newProperty) {
        if (entry.count < minEvidence) continue;
        // A body schema keeps at most as many properties as inference reads from one value.
        if (declared >= INFER_LIMITS.maxProperties) {
          if (truncated.size < 100) truncated.add(`${operation.name}.body`);
          break;
        }
        declared++;
        const copy = editable(operation);
        const target = (copy.body as { schema: Record<string, unknown> }).schema;
        const props = isRecord(target.properties) ? (target.properties as Record<string, JsonSchema>) : {};
        setOwn(props, name, entry.schema);
        target.properties = props;
        add({
          kind: 'body_property_undeclared',
          operation: operation.name,
          at: `body.${name}`,
          message:
            additional === false
              ? `Calls send the body property "${name}", which the closed body schema refuses; declare it`
              : `Calls send the body property "${name}", which the body schema does not declare; declare it`,
          evidence: { count: entry.count, of, from },
          fix: true,
          schema: entry.schema,
        });
      }
      for (const [name, entry] of changed) {
        if (entry.count < minEvidence) continue;
        const copy = editable(operation);
        const target = (copy.body as { schema: Record<string, unknown> }).schema;
        const props = target.properties as Record<string, JsonSchema>;
        setOwn(props, name, widened(props[name] ?? {}, entry.type));
        add({
          kind: 'body_type_changed',
          operation: operation.name,
          at: `body.${name}`,
          message: `The body property "${name}" was sent as ${entry.type}, which its declared type refuses; widen the type`,
          evidence: { count: entry.count, of, from },
          fix: true,
        });
      }
    }
    // Answers: undeclared statuses and the response schema, informational.
    const statuses = new Tally();
    for (const sample of list) if (sample.status !== null) statuses.add(String(sample.status));
    statusSuggestions(operation.name, statuses, of, from, minEvidence, add);
    const responses = succeeded.filter((sample) => sample.responseBody !== null);
    if (responses.length >= minEvidence) {
      where = `${operation.name}.response`;
      const schema = mergeAll(
        responses.map((sample) => sample.responseBody as JsonSchema),
        budget,
      );
      add({
        kind: 'response_schema',
        operation: operation.name,
        at: 'response',
        message:
          'The schema of the successful answers, inferred from their types; operations do not store it, so this is for review',
        evidence: { count: responses.length, of, from },
        fix: false,
        schema,
      });
    }
  }

  // History metadata: statuses per operation, and many refused calls without a payload to say why.
  if (input.statuses && input.statuses.length > 0) {
    const names = new Set(operations.map((operation) => operation.name));
    const perOperation = new Map<string, StatusCount[]>();
    for (const row of input.statuses) {
      if (!names.has(row.operation)) continue;
      const list = perOperation.get(row.operation) ?? [];
      list.push(row);
      perOperation.set(row.operation, list);
    }
    for (const [name, rows] of perOperation) {
      if (byOperation.has(name)) continue;
      const of = rows.reduce((sum, row) => sum + row.count, 0);
      const statuses = new Tally();
      for (const row of rows) if (row.status !== null) statuses.add(String(row.status), row.count);
      statusSuggestions(name, statuses, of, 'history', minEvidence, add);
      const refused = rows.filter((row) => refusedInput(row.status)).reduce((sum, row) => sum + row.count, 0);
      if (refused >= minEvidence && refused * 4 >= of) {
        add({
          kind: 'client_errors',
          operation: name,
          at: '400/422',
          message:
            'The API refused many calls as invalid input: it may now require a parameter or take another type. Turn on payload history for this collection to get a specific fix',
          evidence: { count: refused, of, from: 'history' },
          fix: false,
        });
      }
    }
  }

  // Requests no operation matched: new operations, by method and generalized path.
  const taken = new Set(operations.map((operation) => operation.name));
  const unmatched = new Map<
    string,
    { method: HttpMethod; template: string; parameters: string[]; samples: Sample[] }
  >();
  for (const sample of samples) {
    if (sample.operation !== null || sample.path === null) continue;
    const { template, parameters } = generalize(sample.path);
    if (template === '') continue;
    const key = `${sample.method} ${template}`;
    const entry = unmatched.get(key) ?? { method: sample.method, template, parameters, samples: [] };
    entry.samples.push(sample);
    unmatched.set(key, entry);
  }
  const added: OperationInput[] = [];
  for (const entry of unmatched.values()) {
    if (entry.samples.length < minEvidence || added.length >= SUGGEST_LIMITS.maxNewOperations) continue;
    const name = newName(entry.method, entry.template, taken);
    const query = new Map<string, string>();
    for (const sample of entry.samples) {
      for (const [param, seen] of Object.entries(sample.params)) {
        if (seen.in !== 'query') continue;
        const known = query.get(param);
        query.set(param, known === undefined || known === seen.type ? seen.type : 'string');
      }
    }
    const bodies = entry.samples.filter((sample) => sample.body !== null).map((sample) => sample.body as JsonSchema);
    where = `${name}.body`;
    const operation: OperationInput = {
      name,
      method: entry.method,
      path: entry.template,
      parameters: [
        ...entry.parameters.map((param) => ({
          name: param,
          in: 'path' as const,
          required: true,
          schema: { type: 'string' },
        })),
        ...[...query].map(([param, type]) => ({
          name: param,
          in: 'query' as const,
          required: false,
          schema: { type },
        })),
      ],
      ...(bodies.length > 0 && entry.method !== 'GET' && entry.method !== 'HEAD'
        ? { body: { required: false, schema: mergeAll(bodies, budget) } }
        : {}),
      risk:
        entry.method === 'GET' || entry.method === 'HEAD'
          ? 'read'
          : entry.method === 'DELETE'
            ? 'destructive'
            : 'write',
    };
    added.push(operation);
    add({
      kind: 'operation_undeclared',
      operation: name,
      at: `${entry.method} ${entry.template}`,
      message: `Calls reached ${entry.method} ${entry.template}, which no operation declares; add it (a write starts quarantined; a read runs at once)`,
      evidence: { count: entry.samples.length, of: samples.length, from },
      fix: true,
    });
  }

  return {
    suggestions: out,
    total,
    operations: [...operations.map((operation) => fixed.get(operation.name) ?? operation), ...added],
    changed: [...fixed.keys(), ...added.map((operation) => operation.name)],
    truncated: [...truncated].sort(),
  };
}

function statusSuggestions(
  operation: string,
  statuses: Tally,
  of: number,
  from: 'log' | 'history',
  minEvidence: number,
  add: (suggestion: Suggestion) => void,
): void {
  const seen: Record<string, number> = {};
  for (const [status, count] of [...statuses.counts].sort()) setOwn(seen, status, count);
  for (const [status, count] of [...statuses.counts].sort()) {
    const code = Number(status);
    if (code < 400 || IGNORED_STATUSES.has(code) || count < minEvidence) continue;
    add({
      kind: 'status_undeclared',
      operation,
      at: status,
      message: `The API answered ${count} call(s) with HTTP ${status}, which the operation does not describe; review its description and callers`,
      evidence: { count, of, from },
      fix: false,
      statuses: seen,
    });
  }
}
