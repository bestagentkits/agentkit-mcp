/**
 * GraphQL operations of a REST collection (ADR 0044). A GraphQL operation is a stored `POST`
 * operation whose body the gateway builds itself from a stored document: `{query, operationName,
 * variables}`, or with `persisted` only the document's SHA-256 (the Apollo persisted query
 * extension). The document is parsed when it is stored, and its parse decides what policy sees:
 *
 * - a declared `read` must hold only query operations (no mutation or subscription anywhere in the
 *   document), so a read can never carry a mutation past a read policy;
 * - the selected operation (`operationName`, required when the document holds several) decides the
 *   rest: a mutation needs a declared `write` or `destructive` risk, so it is approved like a write;
 * - a subscription is refused (a REST call reads one answer);
 * - introspection (`__schema`, `__type`, reached directly or through fragments) is refused unless the
 *   owner opts in.
 *
 * Variables are validated against the operation's input schema, which the stored document derives
 * (or an owner's schema checked against the document's variable definitions). Only the lexer and
 * the parts of the grammar classification needs are implemented; anything else is refused.
 */

export type GraphqlOperationType = 'query' | 'mutation' | 'subscription';

export interface GraphqlSpec {
  document: string;
  operationName?: string;
  /** Send only the document's SHA-256 (persisted query extension), never its text. */
  persisted: boolean;
  /** Whether introspection fields may be selected. */
  introspection: boolean;
  /** JSON Schema of the `variables` argument. */
  variables: Record<string, unknown>;
}

export interface ParsedOperation {
  type: GraphqlOperationType;
  name: string | null;
  variables: { name: string; type: string; required: boolean }[];
  /** Field names selected directly (aliases resolved to the field). */
  fields: Set<string>;
  spreads: Set<string>;
}

export interface ParsedDocument {
  operations: ParsedOperation[];
  fragments: Map<string, { fields: Set<string>; spreads: Set<string> }>;
}

export class GraphqlError extends Error {
  override name = 'GraphqlError';
}

export const GRAPHQL_LIMITS = { maxDocumentChars: 16 * 1024, maxDepth: 32, maxTokens: 4000 } as const;

type Token = { kind: 'punct' | 'name' | 'string' | 'number'; value: string };

const PUNCT = new Set(['!', '$', '&', '(', ')', ':', '=', '@', '[', ']', '{', '|', '}']);

function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  const fail = (message: string): never => {
    throw new GraphqlError(`the GraphQL document ${message}`);
  };
  while (index < source.length) {
    const char = source[index] as string;
    if (char === '\ufeff' || char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === ',') {
      index += 1;
    } else if (char === '#') {
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
    } else if (char === '.') {
      if (source.slice(index, index + 3) !== '...') fail('has a stray "."');
      tokens.push({ kind: 'punct', value: '...' });
      index += 3;
    } else if (PUNCT.has(char)) {
      tokens.push({ kind: 'punct', value: char });
      index += 1;
    } else if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index)) as RegExpExecArray;
      tokens.push({ kind: 'name', value: match[0] });
      index += match[0].length;
    } else if (/[-0-9]/.test(char)) {
      const match = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(source.slice(index));
      if (!match) return fail('has a malformed number');
      tokens.push({ kind: 'number', value: match[0] });
      index += match[0].length;
    } else if (source.startsWith('"""', index)) {
      const end = source.indexOf('"""', index + 3);
      let close = end;
      // A block string may hold an escaped `\"""`.
      while (close > 0 && source[close - 1] === '\\') close = source.indexOf('"""', close + 3);
      if (close < 0) fail('has an unterminated block string');
      tokens.push({ kind: 'string', value: source.slice(index + 3, close) });
      index = close + 3;
    } else if (char === '"') {
      let at = index + 1;
      while (at < source.length && source[at] !== '"') {
        if (source[at] === '\n' || source[at] === '\r') fail('has a line break in a string');
        at += source[at] === '\\' ? 2 : 1;
      }
      if (at >= source.length) fail('has an unterminated string');
      tokens.push({ kind: 'string', value: source.slice(index + 1, at) });
      index = at + 1;
    } else {
      fail('has an unexpected character');
    }
    if (tokens.length > GRAPHQL_LIMITS.maxTokens) fail(`is longer than ${GRAPHQL_LIMITS.maxTokens} tokens`);
  }
  return tokens;
}

/** Parse an executable GraphQL document (operations and fragments only). */
export function parseGraphqlDocument(source: string): ParsedDocument {
  if (source.length === 0 || source.length > GRAPHQL_LIMITS.maxDocumentChars) {
    throw new GraphqlError(`the GraphQL document must be 1 to ${GRAPHQL_LIMITS.maxDocumentChars} characters`);
  }
  const tokens = lex(source);
  let at = 0;
  const peek = () => tokens[at];
  const fail = (message: string): never => {
    throw new GraphqlError(`the GraphQL document ${message}`);
  };
  const next = (): Token => tokens[at++] ?? fail('ends early');
  const expect = (value: string) => {
    const token = next();
    if (token.kind !== 'punct' || token.value !== value) fail(`expects "${value}"`);
  };
  const isPunct = (value: string) => peek()?.kind === 'punct' && peek()?.value === value;
  const name = (): string => {
    const token = next();
    if (token.kind !== 'name') fail('expects a name');
    return token.value;
  };

  /** Skip a value (arguments, defaults, directive arguments); variables in it are not tracked. */
  const value = (depth: number): void => {
    if (depth > GRAPHQL_LIMITS.maxDepth) fail('is nested too deeply');
    const token = next();
    if (token.kind === 'punct' && token.value === '$') {
      name();
      return;
    }
    if (token.kind === 'punct' && token.value === '[') {
      while (!isPunct(']')) value(depth + 1);
      expect(']');
      return;
    }
    if (token.kind === 'punct' && token.value === '{') {
      while (!isPunct('}')) {
        name();
        expect(':');
        value(depth + 1);
      }
      expect('}');
      return;
    }
    if (token.kind === 'punct') fail('has a malformed value');
  };
  const argumentsOf = (depth: number) => {
    if (!isPunct('(')) return;
    expect('(');
    while (!isPunct(')')) {
      name();
      expect(':');
      value(depth + 1);
    }
    expect(')');
  };
  const directives = (depth: number) => {
    while (isPunct('@')) {
      expect('@');
      name();
      argumentsOf(depth);
    }
  };
  const typeRef = (): string => {
    let text = '';
    if (isPunct('[')) {
      expect('[');
      text = `[${typeRef()}]`;
      expect(']');
    } else text = name();
    if (isPunct('!')) {
      expect('!');
      text += '!';
    }
    return text;
  };
  const selectionSet = (fields: Set<string>, spreads: Set<string>, depth: number): void => {
    if (depth > GRAPHQL_LIMITS.maxDepth) fail('is nested too deeply');
    expect('{');
    while (!isPunct('}')) {
      if (isPunct('...')) {
        expect('...');
        if (peek()?.kind === 'name' && peek()?.value !== 'on') {
          spreads.add(name());
          directives(depth);
        } else {
          if (peek()?.value === 'on') {
            next();
            name();
          }
          directives(depth);
          selectionSet(fields, spreads, depth + 1);
        }
        continue;
      }
      let field = name();
      if (isPunct(':')) {
        // `alias: field`: the field decides, never the alias.
        expect(':');
        field = name();
      }
      fields.add(field);
      argumentsOf(depth);
      directives(depth);
      if (isPunct('{')) selectionSet(fields, spreads, depth + 1);
    }
    expect('}');
    if (fields.size === 0 && spreads.size === 0) fail('has an empty selection set');
  };

  const document: ParsedDocument = { operations: [], fragments: new Map() };
  while (at < tokens.length) {
    const token = peek() as Token;
    if (token.kind === 'punct' && token.value === '{') {
      const fields = new Set<string>();
      const spreads = new Set<string>();
      selectionSet(fields, spreads, 0);
      document.operations.push({ type: 'query', name: null, variables: [], fields, spreads });
      continue;
    }
    if (token.kind !== 'name') fail('expects an operation or fragment definition');
    if (token.value === 'fragment') {
      next();
      const fragment = name();
      if (fragment === 'on') fail('names a fragment "on"');
      if (next().value !== 'on') fail('expects "on" in a fragment definition');
      name();
      directives(0);
      const fields = new Set<string>();
      const spreads = new Set<string>();
      selectionSet(fields, spreads, 0);
      if (document.fragments.has(fragment)) fail('defines a fragment twice');
      document.fragments.set(fragment, { fields, spreads });
      continue;
    }
    if (token.value !== 'query' && token.value !== 'mutation' && token.value !== 'subscription') {
      fail('holds a definition that is not an operation or fragment (type system definitions are refused)');
    }
    next();
    const type = token.value as GraphqlOperationType;
    const operationName = peek()?.kind === 'name' ? name() : null;
    const variables: ParsedOperation['variables'] = [];
    if (isPunct('(')) {
      expect('(');
      while (!isPunct(')')) {
        expect('$');
        const variable = name();
        expect(':');
        const typeText = typeRef();
        let hasDefault = false;
        if (isPunct('=')) {
          expect('=');
          value(0);
          hasDefault = true;
        }
        directives(0);
        if (variables.some((entry) => entry.name === variable)) fail('declares a variable twice');
        variables.push({ name: variable, type: typeText, required: typeText.endsWith('!') && !hasDefault });
      }
      expect(')');
    }
    directives(0);
    const fields = new Set<string>();
    const spreads = new Set<string>();
    selectionSet(fields, spreads, 0);
    document.operations.push({ type, name: operationName, variables, fields, spreads });
  }
  if (document.operations.length === 0) fail('holds no operation');
  const names = document.operations.map((operation) => operation.name);
  if (document.operations.length > 1 && names.some((entry) => entry === null)) {
    fail('holds an anonymous operation beside others');
  }
  if (new Set(names).size !== names.length) fail('names an operation twice');
  return document;
}

/** Every field an operation selects, through its fragments (each fragment visited once). */
function reachableFields(document: ParsedDocument, operation: ParsedOperation): Set<string> {
  const fields = new Set(operation.fields);
  const seen = new Set<string>();
  const queue = [...operation.spreads];
  while (queue.length > 0) {
    const fragmentName = queue.pop() as string;
    if (seen.has(fragmentName)) continue;
    seen.add(fragmentName);
    const fragment = document.fragments.get(fragmentName);
    if (!fragment) throw new GraphqlError('the GraphQL document spreads a fragment it does not define');
    for (const field of fragment.fields) fields.add(field);
    queue.push(...fragment.spreads);
  }
  return fields;
}

export interface GraphqlClassification {
  /** The operation the request runs. */
  selected: ParsedOperation;
  /** Whether any operation of the document is a mutation or subscription. */
  writes: boolean;
  introspection: boolean;
}

/** Classify a document for `operationName` (required when it holds several operations). */
export function classifyGraphql(document: ParsedDocument, operationName: string | undefined): GraphqlClassification {
  let selected: ParsedOperation | undefined;
  if (operationName === undefined) {
    if (document.operations.length > 1) {
      throw new GraphqlError('the GraphQL document holds several operations; name one with operationName');
    }
    selected = document.operations[0];
  } else {
    selected = document.operations.find((operation) => operation.name === operationName);
    if (!selected) throw new GraphqlError('operationName names no operation of the GraphQL document');
  }
  const operation = selected as ParsedOperation;
  const fields = reachableFields(document, operation);
  return {
    selected: operation,
    writes: document.operations.some((entry) => entry.type !== 'query'),
    introspection: [...fields].some((field) => field === '__schema' || field === '__type'),
  };
}

/** JSON Schema of a GraphQL input type, from its name (custom scalars and input objects stay open). */
function schemaOfType(type: string): Record<string, unknown> {
  const bare = type.replace(/!$/, '');
  if (bare.startsWith('[')) return { type: 'array', items: schemaOfType(bare.slice(1, -1)) };
  switch (bare) {
    case 'Int':
      return { type: 'integer' };
    case 'Float':
      return { type: 'number' };
    case 'String':
    case 'ID':
      return { type: 'string' };
    case 'Boolean':
      return { type: 'boolean' };
    default:
      return {};
  }
}

/** The input schema of `variables` derived from the selected operation's variable definitions. */
export function variablesSchema(operation: ParsedOperation): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const variable of operation.variables) properties[variable.name] = schemaOfType(variable.type);
  const required = operation.variables.filter((variable) => variable.required).map((variable) => variable.name);
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

/**
 * Check an owner's `variables` schema against the operation: an object schema that names only the
 * document's variables, requires every required one, and allows nothing else.
 */
export function checkVariablesSchema(schema: Record<string, unknown>, operation: ParsedOperation): string | null {
  if (schema.type !== 'object') return 'graphql.variables must be an object schema';
  const properties = schema.properties;
  if (
    properties !== undefined &&
    (typeof properties !== 'object' || properties === null || Array.isArray(properties))
  ) {
    return 'graphql.variables.properties must be an object';
  }
  const declared = new Set(operation.variables.map((variable) => variable.name));
  for (const name of Object.keys((properties as Record<string, unknown>) ?? {})) {
    if (!declared.has(name)) return 'graphql.variables names a variable the document does not declare';
  }
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const variable of operation.variables) {
    if (variable.required && !required.includes(variable.name)) {
      return 'graphql.variables must require every variable the document requires';
    }
  }
  if (schema.additionalProperties !== false) return 'graphql.variables must set additionalProperties to false';
  return null;
}

/** The hex SHA-256 of a document (the persisted query id). */
export async function documentHash(document: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(document)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The JSON body of a GraphQL call. `hash` is the document's SHA-256 (computed by the caller once);
 * a persisted operation sends it instead of the text.
 */
export function graphqlBody(spec: GraphqlSpec, variables: unknown, hash: string | null): string {
  return JSON.stringify({
    ...(spec.persisted ? {} : { query: spec.document }),
    ...(spec.operationName !== undefined ? { operationName: spec.operationName } : {}),
    variables: variables ?? {},
    ...(spec.persisted && hash ? { extensions: { persistedQuery: { version: 1, sha256Hash: hash } } } : {}),
  });
}
