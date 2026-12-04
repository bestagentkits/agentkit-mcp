import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import { scrubUpstreamContent } from '../upstream/upstream-error.js';
import { capText, MAX_TITLE_CHARS, TOOL_NAME } from './catalog-model.js';

/**
 * Upstream resources, resource templates and prompts cached per owner's connection in
 * `catalog_items`, next to the tool catalog. The catalog refresh (manual or scheduled) reads the
 * first page of each list the upstream advertises and replaces that connection's rows of each kind
 * it could read in the same batch as the tools; a list it could not read keeps its previous rows.
 * Listing them therefore costs D1 reads only, never an upstream request.
 *
 * Everything stored is untrusted upstream text: names must be well formed, text fields are capped
 * and stripped of hidden characters and of the connection's own credential values on the way in.
 * Unlike tools, these definitions are not fingerprinted or quarantined: they grant nothing by
 * themselves, and every read, prompt or completion runs the governed path at call time.
 */
export type CatalogItemKind = 'resource' | 'resource_template' | 'prompt';

/** Items kept per list and connection; the rest of an upstream page is dropped. */
export const MAX_CATALOG_ITEMS_PER_LIST = 50;
/** Longest resource URI or URI template stored; longer ones are skipped. */
export const MAX_RESOURCE_URI_CHARS = 2048;
/** Longest description stored for a resource, template, prompt or prompt argument. */
export const MAX_ITEM_DESCRIPTION_CHARS = 1000;
/** Most expressions one URI template may hold. */
export const MAX_TEMPLATE_EXPRESSIONS = 16;
/** Most arguments one prompt may declare; a prompt declaring more is skipped. */
export const MAX_PROMPT_ARGUMENTS = 32;
/** Prompt argument names: what a host can send as a JSON object key without surprises. */
export const PROMPT_ARGUMENT_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// Whitespace, controls and characters a URI never contains raw.
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const URI_FORBIDDEN = /[\s\u0000-\u001f\u007f<>"\\^`|]/;
const MIME_TYPE = /^[A-Za-z0-9!#$&^_.+-]{1,64}\/[A-Za-z0-9!#$&^_.+-]{1,64}$/;

export interface ResourceDefinition {
  uri: string;
  name: string;
  title: string | null;
  description: string | null;
  mimeType: string | null;
  size: number | null;
}

export interface ResourceTemplateDefinition {
  uriTemplate: string;
  name: string;
  title: string | null;
  description: string | null;
  mimeType: string | null;
}

export interface PromptArgumentDefinition {
  name: string;
  description: string | null;
  required: boolean;
}

export interface PromptDefinition {
  name: string;
  title: string | null;
  description: string | null;
  arguments: PromptArgumentDefinition[];
}

/** One URI template split into literal text and `{...}` expressions. */
export interface ParsedUriTemplate {
  parts: Array<{ literal: string } | { expression: string }>;
  /** Variable names in order of first use, without modifiers. */
  variables: string[];
}

const EXPRESSION = /\{([^{}]*)\}/g;
const VARIABLE = /^[A-Za-z0-9_.%]+$/;

/**
 * Parse an RFC 6570 URI template. Returns null for a malformed one (a stray brace, an empty or
 * invalid expression, or more than {@link MAX_TEMPLATE_EXPRESSIONS} expressions).
 */
export function parseUriTemplate(template: string): ParsedUriTemplate | null {
  const parts: ParsedUriTemplate['parts'] = [];
  const variables: string[] = [];
  let last = 0;
  for (const match of template.matchAll(EXPRESSION)) {
    const literal = template.slice(last, match.index);
    if (/[{}]/.test(literal)) return null;
    if (literal) parts.push({ literal });
    const body = match[1] ?? '';
    const names = body.replace(/^[+#./;?&]/, '').split(',');
    for (const raw of names) {
      const name = raw.replace(/\*$/, '').replace(/:\d{1,4}$/, '');
      if (!VARIABLE.test(name)) return null;
      if (!variables.includes(name)) variables.push(name);
    }
    parts.push({ expression: match[0] });
    last = match.index + match[0].length;
  }
  const tail = template.slice(last);
  if (/[{}]/.test(tail)) return null;
  if (tail) parts.push({ literal: tail });
  if (parts.filter((part) => 'expression' in part).length > MAX_TEMPLATE_EXPRESSIONS) return null;
  return { parts, variables };
}

function cleanText(value: unknown, max: number, secrets: readonly string[]): string | null {
  if (typeof value !== 'string') return null;
  const text = scrubUpstreamContent(value, secrets).trim();
  return text ? capText(text, max) : null;
}

function isUri(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_RESOURCE_URI_CHARS &&
    URI_SCHEME.test(value) &&
    !URI_FORBIDDEN.test(value)
  );
}

function mimeType(value: unknown): string | null {
  return typeof value === 'string' && MIME_TYPE.test(value) ? value : null;
}

function itemName(value: unknown, fallback: string, secrets: readonly string[]): string {
  return cleanText(value, 128, secrets) ?? fallback;
}

type Untrusted = Record<string, unknown>;
const asRecord = (value: unknown): Untrusted | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Untrusted) : null;

export function sanitizeResource(value: unknown, secrets: readonly string[]): ResourceDefinition | null {
  const item = asRecord(value);
  if (!item || !isUri(item.uri)) return null;
  const size = typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : null;
  return {
    uri: item.uri,
    name: itemName(item.name, item.uri.slice(0, 128), secrets),
    title: cleanText(item.title, MAX_TITLE_CHARS, secrets),
    description: cleanText(item.description, MAX_ITEM_DESCRIPTION_CHARS, secrets),
    mimeType: mimeType(item.mimeType),
    size,
  };
}

export function sanitizeResourceTemplate(
  value: unknown,
  secrets: readonly string[],
): ResourceTemplateDefinition | null {
  const item = asRecord(value);
  if (!item || !isUri(item.uriTemplate) || !parseUriTemplate(item.uriTemplate)) return null;
  return {
    uriTemplate: item.uriTemplate,
    name: itemName(item.name, item.uriTemplate.slice(0, 128), secrets),
    title: cleanText(item.title, MAX_TITLE_CHARS, secrets),
    description: cleanText(item.description, MAX_ITEM_DESCRIPTION_CHARS, secrets),
    mimeType: mimeType(item.mimeType),
  };
}

export function sanitizePrompt(value: unknown, secrets: readonly string[]): PromptDefinition | null {
  const item = asRecord(value);
  if (!item || typeof item.name !== 'string' || !TOOL_NAME.test(item.name)) return null;
  const declared = item.arguments ?? [];
  if (!Array.isArray(declared) || declared.length > MAX_PROMPT_ARGUMENTS) return null;
  const args: PromptArgumentDefinition[] = [];
  for (const entry of declared) {
    const argument = asRecord(entry);
    // An argument the gateway cannot name exactly could never be validated, so the prompt is skipped.
    if (!argument || typeof argument.name !== 'string' || !PROMPT_ARGUMENT_NAME.test(argument.name)) return null;
    if (args.some((existing) => existing.name === argument.name)) return null;
    args.push({
      name: argument.name,
      description: cleanText(argument.description, MAX_ITEM_DESCRIPTION_CHARS, secrets),
      required: argument.required === true,
    });
  }
  return {
    name: item.name,
    title: cleanText(item.title, MAX_TITLE_CHARS, secrets),
    description: cleanText(item.description, MAX_ITEM_DESCRIPTION_CHARS, secrets),
    arguments: args,
  };
}

/** What one refresh read: each list, or null when it was not read (its stored rows are kept). */
export interface CatalogItemLists {
  resources: readonly unknown[] | null;
  resourceTemplates: readonly unknown[] | null;
  prompts: readonly unknown[] | null;
}

interface KeyedDefinition {
  key: string;
  definition: object;
}

function keyed<T extends object>(
  values: readonly unknown[],
  sanitize: (value: unknown, secrets: readonly string[]) => T | null,
  key: (definition: T) => string,
  secrets: readonly string[],
): KeyedDefinition[] {
  const seen = new Set<string>();
  const items: KeyedDefinition[] = [];
  for (const value of values.slice(0, MAX_CATALOG_ITEMS_PER_LIST)) {
    const definition = sanitize(value, secrets);
    if (!definition || seen.has(key(definition))) continue;
    seen.add(key(definition));
    items.push({ key: key(definition), definition });
  }
  return items;
}

/**
 * The statements that replace one connection's stored items of every kind that was read, for the
 * catalog refresh to run in its own batch. `secrets` are the connection's credential values, removed
 * from every stored text.
 */
export function catalogItemStatements(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  lists: CatalogItemLists,
  at: number,
  secrets: readonly string[],
): SqlStatement[] {
  const kinds: Array<[CatalogItemKind, KeyedDefinition[] | null]> = [
    ['resource', lists.resources && keyed(lists.resources, sanitizeResource, (d) => d.uri, secrets)],
    [
      'resource_template',
      lists.resourceTemplates &&
        keyed(lists.resourceTemplates, sanitizeResourceTemplate, (d) => d.uriTemplate, secrets),
    ],
    ['prompt', lists.prompts && keyed(lists.prompts, sanitizePrompt, (d) => d.name, secrets)],
  ];
  const statements: SqlStatement[] = [];
  for (const [kind, items] of kinds) {
    if (items === null) continue;
    statements.push(
      db
        .prepare('DELETE FROM catalog_items WHERE owner = ? AND connection_id = ? AND kind = ?')
        .bind(owner, connectionId, kind),
    );
    for (const item of items) {
      statements.push(
        db
          .prepare(
            `INSERT INTO catalog_items (connection_id, owner, kind, item_key, definition, discovered_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (connection_id, kind, item_key) DO UPDATE
               SET definition = excluded.definition, discovered_at = excluded.discovered_at
             WHERE catalog_items.owner = excluded.owner`,
          )
          .bind(connectionId, owner, kind, item.key, JSON.stringify(item.definition), at),
      );
    }
  }
  return statements;
}

/** One stored item with its connection, as listing reads it. */
export interface CatalogItem<T> {
  connectionId: string;
  connectionName: string;
  definition: T;
}

export type CatalogItemDefinition<K extends CatalogItemKind> = K extends 'resource'
  ? ResourceDefinition
  : K extends 'resource_template'
    ? ResourceTemplateDefinition
    : PromptDefinition;

interface ItemRow {
  connection_id: string;
  connection_name: string;
  definition: string;
}

function parseRows<K extends CatalogItemKind>(rows: ItemRow[]): CatalogItem<CatalogItemDefinition<K>>[] {
  const items: CatalogItem<CatalogItemDefinition<K>>[] = [];
  for (const row of rows) {
    try {
      const definition = JSON.parse(row.definition) as CatalogItemDefinition<K>;
      items.push({ connectionId: row.connection_id, connectionName: row.connection_name, definition });
    } catch {
      // A corrupt row is skipped; the next refresh rewrites it.
    }
  }
  return items;
}

/**
 * Stored items of one kind on the owner's enabled connections among `connectionIds`, ordered by
 * connection name and key, one page at a time (one query; none when no connection is allowed).
 */
export async function listCatalogItems<K extends CatalogItemKind>(
  db: SqlDatabase,
  owner: string,
  kind: K,
  connectionIds: readonly string[],
  page?: { limit: number; offset: number },
): Promise<CatalogItem<CatalogItemDefinition<K>>[]> {
  if (connectionIds.length === 0) return [];
  const placeholders = connectionIds.map(() => '?').join(', ');
  const paging = page ? ' LIMIT ? OFFSET ?' : '';
  const { results } = await db
    .prepare(
      `SELECT i.connection_id, c.name AS connection_name, i.definition FROM catalog_items i
       JOIN upstream_connections c ON c.id = i.connection_id AND c.owner = i.owner
       WHERE i.owner = ? AND i.kind = ? AND c.enabled = 1 AND i.connection_id IN (${placeholders})
       ORDER BY c.name, i.item_key${paging}`,
    )
    .bind(owner, kind, ...connectionIds, ...(page ? [page.limit, page.offset] : []))
    .all<ItemRow>();
  return parseRows<K>(results);
}

/** Every stored item of the given kinds on one of the owner's connections (one query). */
export async function connectionCatalogItems(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  kinds: readonly CatalogItemKind[],
): Promise<Array<{ kind: CatalogItemKind; definition: unknown }>> {
  const placeholders = kinds.map(() => '?').join(', ');
  const { results } = await db
    .prepare(
      `SELECT kind, definition FROM catalog_items
       WHERE owner = ? AND connection_id = ? AND kind IN (${placeholders}) ORDER BY kind, item_key`,
    )
    .bind(owner, connectionId, ...kinds)
    .all<{ kind: CatalogItemKind; definition: string }>();
  const items: Array<{ kind: CatalogItemKind; definition: unknown }> = [];
  for (const row of results) {
    try {
      items.push({ kind: row.kind, definition: JSON.parse(row.definition) });
    } catch {
      // Skipped like in listing.
    }
  }
  return items;
}
