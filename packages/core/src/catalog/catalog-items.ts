import { canonicalJson } from '../policy/canonical-json.js';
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
 *
 * Like tools, every item is fingerprinted over its full model-visible upstream definition (see
 * {@link itemFingerprint}) and keeps the fingerprint its owner approved. A new item is approved as
 * first seen, unless the deployment requires approval of new upstream definitions
 * (`UPSTREAM_REQUIRE_TOOL_APPROVAL`); a changed one is `quarantined` until a manager approves the new
 * fingerprint through the management API; one no longer listed becomes `stale` and keeps its
 * approval, so coming back changed still quarantines it. Only `active` items are listed, read,
 * fetched or completed. The state is computed in SQL from the stored approval, so a refresh racing
 * an approval never overwrites it with a stale read.
 */
export type CatalogItemKind = 'resource' | 'resource_template' | 'prompt';
export const CATALOG_ITEM_KINDS: readonly CatalogItemKind[] = ['resource', 'resource_template', 'prompt'];

/** `active` items are served; `quarantined` ones wait for approval; `stale` ones left the upstream. */
export type CatalogItemState = 'active' | 'quarantined' | 'stale';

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

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * Stable identity of one upstream item definition: `sha256:<hex>` over the canonical JSON of every
 * model-visible field, taken from the full upstream value before capping or scrubbing, so a change
 * past a cap or hidden in a stripped character still changes it. Resources and templates cover
 * their URI or template, name, title, description and MIME type; prompts their name, title,
 * description and each argument's name, description and required flag. Non-string values hash as
 * `null`.
 */
export async function itemFingerprint(kind: CatalogItemKind, value: unknown): Promise<string> {
  const item = asRecord(value) ?? {};
  const common = { kind, name: str(item.name), title: str(item.title), description: str(item.description) };
  const material =
    kind === 'prompt'
      ? {
          ...common,
          arguments: (Array.isArray(item.arguments) ? item.arguments : []).map((entry) => {
            const argument = asRecord(entry) ?? {};
            return {
              name: str(argument.name),
              description: str(argument.description),
              required: argument.required === true,
            };
          }),
        }
      : {
          ...common,
          [kind === 'resource' ? 'uri' : 'uriTemplate']: str(kind === 'resource' ? item.uri : item.uriTemplate),
          mimeType: str(item.mimeType),
        };
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(material))),
  );
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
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
  fingerprint: string;
}

async function keyed<T extends object>(
  kind: CatalogItemKind,
  values: readonly unknown[],
  sanitize: (value: unknown, secrets: readonly string[]) => T | null,
  key: (definition: T) => string,
  secrets: readonly string[],
): Promise<KeyedDefinition[]> {
  const seen = new Set<string>();
  const items: KeyedDefinition[] = [];
  for (const value of values.slice(0, MAX_CATALOG_ITEMS_PER_LIST)) {
    const definition = sanitize(value, secrets);
    if (!definition || seen.has(key(definition))) continue;
    seen.add(key(definition));
    items.push({ key: key(definition), definition, fingerprint: await itemFingerprint(kind, value) });
  }
  return items;
}

/**
 * The statements that update one connection's stored items of every kind that was read, for the
 * catalog refresh to run in its own batch: each listed item is upserted (keeping its stored
 * approval, with the state computed from it) and every other item of that kind becomes `stale`.
 * `secrets` are the connection's credential values, removed from every stored text. With
 * `requireApproval`, an item never seen before starts quarantined.
 */
export async function catalogItemStatements(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  lists: CatalogItemLists,
  at: number,
  secrets: readonly string[],
  options: { requireApproval?: boolean } = {},
): Promise<SqlStatement[]> {
  const kinds: Array<[CatalogItemKind, KeyedDefinition[] | null]> = [
    [
      'resource',
      lists.resources && (await keyed('resource', lists.resources, sanitizeResource, (d) => d.uri, secrets)),
    ],
    [
      'resource_template',
      lists.resourceTemplates &&
        (await keyed(
          'resource_template',
          lists.resourceTemplates,
          sanitizeResourceTemplate,
          (d) => d.uriTemplate,
          secrets,
        )),
    ],
    ['prompt', lists.prompts && (await keyed('prompt', lists.prompts, sanitizePrompt, (d) => d.name, secrets))],
  ];
  const statements: SqlStatement[] = [];
  for (const [kind, items] of kinds) {
    if (items === null) continue;
    statements.push(
      db
        .prepare(
          `UPDATE catalog_items SET state = 'stale'
           WHERE owner = ? AND connection_id = ? AND kind = ? AND state != 'stale'
             AND item_key NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(owner, connectionId, kind, JSON.stringify(items.map((item) => item.key))),
    );
    for (const item of items) {
      const approved = options.requireApproval ? null : item.fingerprint;
      statements.push(
        db
          .prepare(
            `INSERT INTO catalog_items (connection_id, owner, kind, item_key, definition, fingerprint,
               approved_fingerprint, state, discovered_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (connection_id, kind, item_key) DO UPDATE
               SET definition = excluded.definition, fingerprint = excluded.fingerprint,
                 state = CASE WHEN catalog_items.approved_fingerprint IS excluded.fingerprint
                   THEN 'active' ELSE 'quarantined' END,
                 discovered_at = excluded.discovered_at
             WHERE catalog_items.owner = excluded.owner`,
          )
          .bind(
            connectionId,
            owner,
            kind,
            item.key,
            JSON.stringify(item.definition),
            item.fingerprint,
            approved,
            approved === null ? 'quarantined' : 'active',
            at,
          ),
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
 * Active stored items of one kind on the owner's enabled connections among `connectionIds`, ordered
 * by connection name and key, one page at a time (one query; none when no connection is allowed).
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
       WHERE i.owner = ? AND i.kind = ? AND i.state = 'active' AND c.enabled = 1 AND i.connection_id IN (${placeholders})
       ORDER BY c.name, i.item_key${paging}`,
    )
    .bind(owner, kind, ...connectionIds, ...(page ? [page.limit, page.offset] : []))
    .all<ItemRow>();
  return parseRows<K>(results);
}

/** Every active stored item of the given kinds on one of the owner's connections (one query). */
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
       WHERE owner = ? AND connection_id = ? AND kind IN (${placeholders}) AND state = 'active'
       ORDER BY kind, item_key`,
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

/** One stored item as the management API shows it, in any state. */
export interface ManagedCatalogItem {
  connectionId: string;
  connectionName: string;
  kind: CatalogItemKind;
  key: string;
  state: CatalogItemState;
  fingerprint: string;
  /** Whether the current fingerprint is the approved one. */
  approved: boolean;
  definition: ResourceDefinition | ResourceTemplateDefinition | PromptDefinition;
  discoveredAt: number;
}

interface ManagedRow {
  connection_id: string;
  connection_name: string;
  kind: CatalogItemKind;
  item_key: string;
  state: CatalogItemState;
  fingerprint: string;
  approved_fingerprint: string | null;
  definition: string;
  discovered_at: number;
}

function toManaged(row: ManagedRow): ManagedCatalogItem | null {
  try {
    return {
      connectionId: row.connection_id,
      connectionName: row.connection_name,
      kind: row.kind,
      key: row.item_key,
      state: row.state,
      fingerprint: row.fingerprint,
      approved: row.approved_fingerprint === row.fingerprint,
      definition: JSON.parse(row.definition) as ManagedCatalogItem['definition'],
      discoveredAt: row.discovered_at,
    };
  } catch {
    return null;
  }
}

const MANAGED_COLUMNS = `i.connection_id, c.name AS connection_name, i.kind, i.item_key, i.state, i.fingerprint,
  i.approved_fingerprint, i.definition, i.discovered_at`;

/**
 * One page of the owner's stored items of `kinds`, in every state, on any connection or on
 * `connectionId` only, ordered by connection name, kind and key (one query). Reads one more row than
 * the page to tell whether another page follows.
 */
export async function listManagedCatalogItems(
  db: SqlDatabase,
  owner: string,
  kinds: readonly CatalogItemKind[],
  connectionId: string | null,
  page: { limit: number; offset: number },
): Promise<{ items: ManagedCatalogItem[]; nextOffset: number | null }> {
  const { results } = await db
    .prepare(
      `SELECT ${MANAGED_COLUMNS} FROM catalog_items i
       JOIN upstream_connections c ON c.id = i.connection_id AND c.owner = i.owner
       WHERE i.owner = ? AND i.kind IN (SELECT value FROM json_each(?)) AND (? IS NULL OR i.connection_id = ?)
       ORDER BY c.name, i.connection_id, i.kind, i.item_key LIMIT ? OFFSET ?`,
    )
    .bind(owner, JSON.stringify(kinds), connectionId, connectionId, page.limit + 1, page.offset)
    .all<ManagedRow>();
  return {
    items: results.slice(0, page.limit).flatMap((row) => toManaged(row) ?? []),
    nextOffset: results.length > page.limit ? page.offset + page.limit : null,
  };
}

async function managedItem(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  kind: CatalogItemKind,
  key: string,
): Promise<ManagedCatalogItem | null> {
  const row = await db
    .prepare(
      `SELECT ${MANAGED_COLUMNS} FROM catalog_items i
       JOIN upstream_connections c ON c.id = i.connection_id AND c.owner = i.owner
       WHERE i.owner = ? AND i.connection_id = ? AND i.kind = ? AND i.item_key = ?`,
    )
    .bind(owner, connectionId, kind, key)
    .first<ManagedRow>();
  return row ? toManaged(row) : null;
}

export type CatalogItemApproval =
  | { ok: true; item: ManagedCatalogItem }
  | { ok: false; reason: 'not_found' | 'fingerprint_mismatch' };

/**
 * Approve the fingerprint a manager reviewed for one of the owner's items, clearing its quarantine
 * (3 queries). A different current fingerprint is refused, and the write itself is bound to the
 * reviewed one, so a refresh racing the approval is never approved blindly.
 */
export async function approveCatalogItem(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  kind: CatalogItemKind,
  key: string,
  expectedFingerprint: string,
): Promise<CatalogItemApproval> {
  const current = await managedItem(db, owner, connectionId, kind, key);
  if (!current) return { ok: false, reason: 'not_found' };
  if (current.fingerprint !== expectedFingerprint) return { ok: false, reason: 'fingerprint_mismatch' };
  await db
    .prepare(
      `UPDATE catalog_items SET approved_fingerprint = fingerprint,
         state = CASE WHEN state = 'quarantined' THEN 'active' ELSE state END
       WHERE owner = ? AND connection_id = ? AND kind = ? AND item_key = ? AND fingerprint = ?`,
    )
    .bind(owner, connectionId, kind, key, expectedFingerprint)
    .run();
  const item = await managedItem(db, owner, connectionId, kind, key);
  return item ? { ok: true, item } : { ok: false, reason: 'not_found' };
}
