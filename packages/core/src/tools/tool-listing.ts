import type { ListToolsResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { UnlistedGroup } from '../modules/module.js';

/** The gateway tool that serves full definitions on demand; the listing is compact only where it is registered. */
export const DESCRIBE_TOOL = 'mcp_get_tool';

type Tool = ListToolsResult['tools'][number];
type ListHandler = (request: unknown, context: ServerContext) => Promise<unknown>;

/** The full `tools/list` handler of each server whose listing is compact, for on-demand definitions. */
const fullListings = new WeakMap<
  McpServer,
  {
    list: (context: ServerContext) => Promise<ListToolsResult>;
    staticTools: ReadonlySet<string>;
    unlisted: () => Promise<readonly UnlistedGroup[]>;
  }
>();

/**
 * The summary of a description: the text before its first blank line. A description written as a
 * summary paragraph followed by detail paragraphs lists only the summary; a one-paragraph
 * description is its own summary.
 */
export function summary(description: string): string {
  const end = description.indexOf('\n\n');
  return end === -1 ? description : description.slice(0, end).trimEnd();
}

type Schema = Record<string, unknown>;
const isSchema = (value: unknown): value is Schema => !!value && typeof value === 'object' && !Array.isArray(value);

/** Whether a reduced schema limits its values beyond its type. */
const restrictsValues = (schema: Schema): boolean =>
  schema.enum !== undefined || schema.const !== undefined || schema.anyOf !== undefined || schema.oneOf !== undefined;

/**
 * The type and allowed values of a schema: its `type`, `enum` and `const`. A union (`anyOf`/`oneOf`)
 * lists its member types; when a member restricts its values (a nullable enum), the union is kept as
 * members reduced the same way, so the allowed values survive and still apply only to their member.
 */
function typeAndValues(schema: Schema): Schema {
  const out: Schema = {};
  if (schema.type !== undefined) out.type = schema.type;
  if (schema.enum !== undefined) out.enum = schema.enum;
  if (schema.const !== undefined) out.const = schema.const;
  if (schema.type !== undefined) return out;
  for (const keyword of ['anyOf', 'oneOf'] as const) {
    const union = schema[keyword];
    if (!Array.isArray(union)) continue;
    const members = union.filter(isSchema).map(typeAndValues);
    if (members.some(restrictsValues)) out[keyword] = members;
    else {
      // JSON Schema requires the names in a `type` list to be unique, and OpenAI-based hosts reject
      // the whole server over one duplicate: a union of two objects lists `object` once.
      const types = [...new Set(members.flatMap((member) => (member.type === undefined ? [] : [member.type]).flat()))];
      if (types.length === 1) out.type = types[0];
      else if (types.length > 1) out.type = types;
    }
    break;
  }
  return out;
}

/** What a listed array keeps of its items: their type and allowed values, never nested properties. */
function compactItems(items: unknown): Schema | undefined {
  return isSchema(items) ? typeAndValues(items) : undefined;
}

/**
 * One top-level property as the compact listing shows it: its type (the member types of a nullable
 * or union), allowed values (also those of a union member), item type and values, summary and
 * extension (`x-`) keywords. Validation keywords, defaults and nested properties are left to the
 * full definition; the server still validates every call against it.
 */
function compactProperty(property: unknown): Schema {
  if (!isSchema(property)) return {};
  const out: Schema = typeAndValues(property);
  const items = property.type === 'array' ? compactItems(property.items) : undefined;
  if (items) out.items = items;
  if (typeof property.description === 'string') out.description = summary(property.description);
  // Extension keywords (`x-mcp-file` of the MCP File Transfer extension) tell a client how to fill
  // the property, so they stay.
  for (const [key, value] of Object.entries(property)) if (key.startsWith('x-')) out[key] = value;
  return out;
}

/** Keywords whose value is one subschema. */
const SUBSCHEMA_KEYWORDS = [
  'items',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'not',
  'contains',
  'propertyNames',
  'if',
  'then',
  'else',
] as const;
/** Keywords whose value is a list of subschemas. */
const SUBSCHEMA_LIST_KEYWORDS = ['anyOf', 'oneOf', 'allOf', 'prefixItems', 'items'] as const;
/** Keywords whose value maps names to subschemas. */
const SUBSCHEMA_MAP_KEYWORDS = [
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
] as const;

const allowsObject = (type: unknown): boolean => type === 'object' || (Array.isArray(type) && type.includes('object'));

/**
 * A copy of a listed schema in which every schema that may be an object carries a `properties` map,
 * empty where it had none. ChatGPT validates every listed tool and, when one object schema anywhere
 * in a listing has no `properties` ("object schema missing properties"), shows none of the server's
 * tools. An empty map constrains nothing, so validation is unchanged.
 */
export function withObjectProperties<T>(schema: T): T {
  if (!isSchema(schema)) return schema;
  const out: Schema = { ...schema };
  for (const keyword of SUBSCHEMA_KEYWORDS) {
    if (isSchema(out[keyword])) out[keyword] = withObjectProperties(out[keyword]);
  }
  for (const keyword of SUBSCHEMA_LIST_KEYWORDS) {
    const list = out[keyword];
    if (Array.isArray(list)) out[keyword] = list.map((member) => withObjectProperties(member));
  }
  for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
    const map = out[keyword];
    if (isSchema(map)) {
      out[keyword] = Object.fromEntries(
        Object.entries(map).map(([name, child]) => [name, withObjectProperties(child)]),
      );
    }
  }
  if (allowsObject(out.type) && !isSchema(out.properties)) out.properties = {};
  // Justified cast: the copy keeps every key of the input and only adds `properties` maps.
  return out as T;
}

/** An input schema reduced to what a model needs to form a call; every object lists `properties`. */
export function compactInputSchema(schema: Tool['inputSchema']): Tool['inputSchema'] {
  const properties = isSchema(schema.properties) ? schema.properties : {};
  const names = Object.keys(properties);
  // Justified cast: every value is copied from the listed (JSON) schema, so the result is JSON too.
  return withObjectProperties({
    type: 'object',
    properties: Object.fromEntries(names.map((name) => [name, compactProperty(properties[name])])),
    ...(Array.isArray(schema.required) && schema.required.length > 0 ? { required: schema.required } : {}),
  } as Tool['inputSchema']);
}

/**
 * The compact listing of one tool: name, title and every other field as registered, with the
 * description cut to its summary, the input schema compacted, no output schema and, on a read-only
 * tool, no hint that only a writing tool can carry. The output schema only lets a client check
 * structured results, which the server keeps returning.
 */
export function compactTool(tool: Tool): Tool {
  const { outputSchema: _outputSchema, ...rest } = tool;
  return {
    ...rest,
    ...(tool.description === undefined ? {} : { description: summary(tool.description) }),
    inputSchema: compactInputSchema(tool.inputSchema),
    ...(tool.annotations === undefined ? {} : { annotations: compactAnnotations(tool.annotations) }),
  };
}

/**
 * The annotations without the hints MCP defines as meaningful only when `readOnlyHint` is false
 * (`destructiveHint`, `idempotentHint`), on a read-only tool.
 */
function compactAnnotations(annotations: NonNullable<Tool['annotations']>): NonNullable<Tool['annotations']> {
  if (annotations.readOnlyHint !== true) return annotations;
  const { destructiveHint: _destructive, idempotentHint: _idempotent, ...rest } = annotations;
  return rest;
}

/**
 * The `tools/list` handler installed on `server` right now, taken through `_getRequestHandler` as
 * the other `tools/list` wrappers do (SDK internals pinned with the SDK version).
 */
export function currentToolsList(server: McpServer): ListHandler {
  // Justified cast: the accessor is `protected` on the SDK's Protocol class and has no public twin.
  const protocol = server.server as unknown as { _getRequestHandler(method: string): ListHandler | undefined };
  const list = protocol._getRequestHandler('tools/list');
  if (!list) throw new Error('the MCP SDK did not install its tool handlers');
  return list;
}

/** A tool with every object schema of its input and output schema given a `properties` map. */
function withListedSchemas(tool: Tool): Tool {
  return {
    ...tool,
    inputSchema: withObjectProperties(tool.inputSchema),
    ...(tool.outputSchema === undefined ? {} : { outputSchema: withObjectProperties(tool.outputSchema) }),
  };
}

/**
 * Gives every object schema in every listed tool's input and output schema a `properties` map (see
 * {@link withObjectProperties}), whatever wrapped the listing before. Install it after every other
 * `tools/list` wrapper: a caller whose listing is not compact (no `mcp:discover`) still gets the
 * full schemas, and those must satisfy ChatGPT too.
 */
export function serveObjectSchemaProperties(server: McpServer): void {
  const list = currentToolsList(server);
  server.server.setRequestHandler('tools/list', async (request, context) => {
    const listed = (await list(request, context)) as ListToolsResult;
    return {
      ...listed,
      tools: listed.tools.map(withListedSchemas),
    };
  });
}

/**
 * Lists the statically registered tools compactly (progressive disclosure, ADR 0047): every tool is
 * still listed and callable, but the listing carries summaries, while the full definition of each is
 * served on demand by {@link fullToolDefinition} (`mcp_get_tool` with no server). Dynamic tools
 * (an owner's direct upstream tools) are listed exactly as before. Install it last, once every other
 * `tools/list` wrapper is in place. `listOwnTools` is the SDK's listing of the registered tools,
 * captured before any dynamic source wraps it: a full definition is read from it, so describing one
 * gateway tool never reads stored upstream tools. `unlisted` names the tools the caller's listing leaves out.
 */
export function serveCompactToolListing(
  server: McpServer,
  staticTools: ReadonlySet<string>,
  listOwnTools: ListHandler,
  unlisted: () => Promise<readonly UnlistedGroup[]>,
): void {
  const list = currentToolsList(server);
  fullListings.set(server, {
    list: async (context) => (await listOwnTools({ method: 'tools/list', params: {} }, context)) as ListToolsResult,
    staticTools,
    unlisted,
  });
  server.server.setRequestHandler('tools/list', async (request, context) => {
    const listed = (await list(request, context)) as ListToolsResult;
    return { ...listed, tools: listed.tools.map((tool) => (staticTools.has(tool.name) ? compactTool(tool) : tool)) };
  });
}

/**
 * The full listed definition of one of this server's own tools (description, input and output
 * schema, annotations), or undefined when the server lists no such tool of its own for this caller
 * or its listing is not compact. Direct upstream tools are described by server and tool instead.
 */
export async function fullToolDefinition(
  server: McpServer,
  name: string,
  context: ServerContext,
): Promise<Tool | undefined> {
  const full = fullListings.get(server);
  if (!full?.staticTools.has(name)) return undefined;
  const tool = (await full.list(context)).tools.find((entry) => entry.name === name);
  return tool && withListedSchemas(tool);
}

/**
 * The full definitions of this server's own tools that the caller's listing leaves out, for a search
 * that has to find them (ADR 0091); empty for a caller that is listed everything it may call.
 */
export async function unlistedOwnTools(server: McpServer, context: ServerContext): Promise<Tool[]> {
  const full = fullListings.get(server);
  if (!full) return [];
  const names = new Set((await full.unlisted()).flatMap((group) => group.tools));
  if (names.size === 0) return [];
  return (await full.list(context)).tools.filter((tool) => names.has(tool.name));
}
