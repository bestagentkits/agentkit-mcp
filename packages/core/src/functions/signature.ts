/**
 * A TypeScript declaration of a function version's typed interface, written from its input and
 * output schemas (the function schema subset), so an agent or a person reads one line instead of two
 * schemas. Property names are quoted when they are not identifiers; literal values come from `enum`
 * and `const` as JSON. Bounded by the schema bounds of `schema-compat.ts`.
 */

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function literal(value: unknown): string {
  return value === null || typeof value !== 'object' ? JSON.stringify(value) : 'unknown';
}

function single(type: unknown, schema: Record<string, unknown>, depth: number): string {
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
    case 'array':
      return `Array<${typeOf(schema.items, depth + 1)}>`;
    case 'object':
      return objectType(schema, depth);
    default:
      return 'unknown';
  }
}

function objectType(schema: Record<string, unknown>, depth: number): string {
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const members = Object.entries(properties).map(([name, value]) => {
    const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
    return `${key}${required.has(name) ? '' : '?'}: ${typeOf(value, depth + 1)}`;
  });
  const extra = schema.additionalProperties;
  if (extra !== false && extra !== undefined && extra !== true) {
    members.push(`[key: string]: ${typeOf(extra, depth + 1)}`);
  } else if (extra === undefined || extra === true) {
    if (members.length === 0) return 'Record<string, unknown>';
  }
  return members.length === 0 ? '{}' : `{ ${members.join('; ')} }`;
}

/** The TypeScript type of one schema position. */
export function typeOf(schema: unknown, depth = 0): string {
  if (depth > 12) return 'unknown';
  if (schema === false) return 'never';
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return 'unknown';
  const node = schema as Record<string, unknown>;
  if (node.const !== undefined) return literal(node.const);
  if (Array.isArray(node.enum)) return node.enum.map(literal).join(' | ') || 'never';
  if (node.type === undefined) return node.properties ? objectType(node, depth) : 'unknown';
  const types = Array.isArray(node.type) ? node.type : [node.type];
  return [...new Set(types.map((type) => single(type, node, depth)))].join(' | ');
}

/** `declare function <name>(input: ...): Promise<...>;` for one version. */
export function signatureOf(name: string, inputSchema: unknown, outputSchema: unknown): string {
  return `declare function ${name}(input: ${typeOf(inputSchema)}): Promise<${typeOf(outputSchema)}>;`;
}
