/**
 * TypeScript declarations of the Code Mode SDK (ADR 0042), generated from the catalog rows a caller
 * may call: one `tools.<server>.<tool>(args, options)` signature per tool, its argument type from
 * the tool's input schema and its result type from the output schema when the tool declares one.
 * The schemas are upstream text, so the conversion is bounded (depth, members, literal length) and
 * everything model-visible is escaped: a name becomes a JSON string literal and a description can
 * never close its comment.
 */

const MAX_DEPTH = 6;
const MAX_MEMBERS = 64;
const MAX_LITERAL = 120;
const MAX_DOC = 160;

export interface DeclaredTool {
  server: string;
  tool: string;
  description: string | null;
  risk: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (name: string) => (IDENTIFIER.test(name) ? name : JSON.stringify(name));

function literal(value: unknown): string {
  if (typeof value === 'string')
    return JSON.stringify(value.length > MAX_LITERAL ? value.slice(0, MAX_LITERAL) : value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return JSON.stringify(value);
  return 'unknown';
}

/** One line of a doc comment: whitespace folded, capped, and unable to end the comment. */
export function docText(text: string | null | undefined): string {
  if (!text) return '';
  const folded = text.replace(/\s+/g, ' ').trim();
  const capped = folded.length > MAX_DOC ? `${folded.slice(0, MAX_DOC - 1)}…` : folded;
  return capped.replace(/\*\//g, '* /');
}

const join = (parts: string[], separator: string) => {
  const unique = [...new Set(parts)];
  return unique.length === 1 ? (unique[0] as string) : `(${unique.join(separator)})`;
};

/** The TypeScript type a JSON Schema describes, as far as it can be read within the bounds. */
export function schemaType(schema: unknown, depth = 0, indent = ''): string {
  if (schema === true || schema === undefined) return 'unknown';
  if (!isObject(schema) || depth > MAX_DEPTH) return 'unknown';
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return join(schema.enum.slice(0, MAX_MEMBERS).map(literal), ' | ');
  }
  for (const [keyword, separator] of [
    ['anyOf', ' | '],
    ['oneOf', ' | '],
    ['allOf', ' & '],
  ] as const) {
    const parts = schema[keyword];
    if (Array.isArray(parts) && parts.length > 0) {
      return join(
        parts.slice(0, MAX_MEMBERS).map((part) => schemaType(part, depth + 1, indent)),
        separator,
      );
    }
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
  if (types.length > 1) {
    return join(
      types.map((type) => schemaType({ ...schema, type }, depth + 1, indent)),
      ' | ',
    );
  }
  const type = types[0] ?? (isObject(schema.properties) ? 'object' : schema.items !== undefined ? 'array' : undefined);
  switch (type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      const item = schemaType(schema.items, depth + 1, indent);
      return /^[\w.]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
    }
    case 'object':
      return objectType(schema, depth, indent);
    default:
      return 'unknown';
  }
}

function objectType(schema: Record<string, unknown>, depth: number, indent: string): string {
  const properties = isObject(schema.properties) ? Object.entries(schema.properties).slice(0, MAX_MEMBERS) : [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((n) => typeof n === 'string') : []);
  const extra = schema.additionalProperties;
  if (properties.length === 0) {
    if (extra === false) return 'Record<string, never>';
    return `Record<string, ${isObject(extra) ? schemaType(extra, depth + 1, indent) : 'unknown'}>`;
  }
  const inner = `${indent}  `;
  const lines = properties.map(([name, property]) => {
    const doc = isObject(property) ? docText(typeof property.description === 'string' ? property.description : '') : '';
    const optional = required.has(name) ? '' : '?';
    const comment = doc ? `${inner}/** ${doc} */\n` : '';
    return `${comment}${inner}${key(name)}${optional}: ${schemaType(property, depth + 1, inner)};`;
  });
  if (extra !== undefined && extra !== false) {
    lines.push(`${inner}[key: string]: unknown;`);
  }
  return `{\n${lines.join('\n')}\n${indent}}`;
}

const PREAMBLE = `/**
 * Code Mode SDK. Every call is its own governed gateway call (policy, approvals, rate limit, audit).
 * A refused call throws ToolError; a call that needs a person's approval ends the whole run.
 * No network, timers or modules: reach the outside only through tools or call().
 */
declare class ToolError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly remediation?: string;
  /** The tool's own error answer, when the tool itself failed. */
  readonly result?: unknown;
}
interface CallOptions {
  /** Refuse the call if the tool changed since you read these declarations. */
  fingerprint?: string;
  /** REST only: the environment to call (default: the active one). */
  environment?: string;
  /** REST only: filter the response body before it reaches the code. */
  projection?: { syntax: 'jsonpath' | 'jmespath'; expression: string };
  /** REST only: pagination control. */
  page?: { cursor?: string; page?: number; offset?: number; follow?: number };
}
declare function call(server: string, tool: string, args?: object, options?: CallOptions): Promise<unknown>;
declare const console: { log(...values: unknown[]): void; info(...values: unknown[]): void; warn(...values: unknown[]): void; error(...values: unknown[]): void };
`;

/**
 * The declarations for `entries`, grouped by server in the given order. A result type that several
 * tools share (every REST operation answers the same envelope) is declared once as `Result<n>`.
 */
export function sdkDeclarations(entries: readonly DeclaredTool[]): string {
  const results = entries.map((tool) => (tool.outputSchema ? schemaType(tool.outputSchema, 0, '') : 'unknown'));
  const uses = new Map<string, number>();
  for (const type of results) uses.set(type, (uses.get(type) ?? 0) + 1);
  const aliases = new Map<string, string>();
  for (const [type, count] of uses) {
    if (count > 1 && type.includes('\n')) aliases.set(type, `Result${aliases.size + 1}`);
  }
  const servers = new Map<string, string[]>();
  entries.forEach((tool, index) => {
    const doc = docText(tool.description);
    const comment = `    /** ${doc ? `${doc} ` : ''}(risk: ${docText(tool.risk)}) */\n`;
    const args = schemaType(tool.inputSchema, 0, '    ');
    const own = results[index] as string;
    const result = aliases.get(own) ?? (tool.outputSchema ? schemaType(tool.outputSchema, 0, '    ') : 'unknown');
    const list = servers.get(tool.server) ?? [];
    list.push(`${comment}    ${key(tool.tool)}(args: ${args}, options?: CallOptions): Promise<${result}>;`);
    servers.set(tool.server, list);
  });
  const named = [...aliases].map(([type, name]) => `type ${name} = ${type};\n`).join('');
  const blocks = [...servers].map(([server, members]) => `  ${key(server)}: {\n${members.join('\n')}\n  };`);
  return `${PREAMBLE}${named}declare const tools: {\n${blocks.join('\n')}\n};\n`;
}
