import { canonicalJson } from '../policy/canonical-json.js';
import { batchChanges, type ChangeCommit, plainCommit, type SqlDatabase, type SqlStatement } from '../store/sql.js';
import { scrubUpstreamContent } from '../upstream/upstream-error.js';
import { capText, HOLD_ASSIGNMENT, HOLD_MARKERS, holdOf, MAX_TITLE_CHARS, TOOL_NAME } from './catalog-model.js';
import { toolNameHash } from './fingerprint.js';

/**
 * Upstream resources, resource templates and prompts cached per owner's connection in
 * `catalog_items`, next to the tool catalog. The catalog refresh (manual or scheduled) reads the
 * first page of each list the upstream advertises and replaces that connection's rows of each kind
 * it could read in the same batch as the tools; a list it could not read keeps its previous rows.
 * Listing them therefore costs D1 reads only, never an upstream request.
 *
 * Resources and templates with a `ui:` URI (MCP Apps view documents, see {@link isViewUri}) are
 * skipped like malformed ones, since the gateway forwards no upstream view.
 *
 * Everything stored is untrusted upstream text: names must be well formed, text fields are capped
 * and stripped of hidden characters and of the connection's own credential values on the way in.
 *
 * Like tools, every item is fingerprinted over its full model-visible upstream definition (see
 * {@link itemFingerprint}) and keeps the fingerprint its owner approved. A new item starts
 * `quarantined` (pending its first approval) unless the owner turned on the connection's
 * `autoApproveContent` and the deployment does not require approval of new upstream definitions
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

const VIEW_URI = /^ui:/i;

/**
 * Whether a resource URI or URI template names an MCP Apps view document (`ui:` scheme, which like
 * every URI scheme is case-insensitive). The gateway forwards no upstream view, so such an item is
 * neither stored nor served.
 */
export function isViewUri(uri: string): boolean {
  return VIEW_URI.test(uri);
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
  if (!item || !isUri(item.uri) || isViewUri(item.uri)) return null;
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
  if (!item || !isUri(item.uriTemplate) || isViewUri(item.uriTemplate) || !parseUriTemplate(item.uriTemplate)) {
    return null;
  }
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
  /** The hash ending a prompt's hashed alias (see `toolAlias`), so a listing page can check it is unique. */
  nameHash: string | null;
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
    items.push({
      key: key(definition),
      definition,
      fingerprint: await itemFingerprint(kind, value),
      nameHash: kind === 'prompt' ? await toolNameHash(key(definition)) : null,
    });
  }
  return items;
}

/**
 * The statements that update one connection's stored items of every kind that was read, for the
 * catalog refresh to run in its own batch: each listed item is upserted (keeping its stored
 * approval, with the state computed from it) and every other item of that kind becomes `stale`.
 * `secrets` are the connection's credential values, removed from every stored text. With
 * `requireApproval`, an item never seen before starts quarantined, waiting for its first approval;
 * without it, an item never approved (new, or still waiting for its first approval) is approved as
 * listed. An item approved once keeps its approval, so a changed one is quarantined either way.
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
               approved_fingerprint, state, discovered_at, name_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (connection_id, kind, item_key) DO UPDATE
               SET definition = excluded.definition, fingerprint = excluded.fingerprint,
                 approved_fingerprint = COALESCE(catalog_items.approved_fingerprint, excluded.approved_fingerprint),
                 state = CASE WHEN COALESCE(catalog_items.approved_fingerprint, excluded.approved_fingerprint)
                   IS excluded.fingerprint THEN 'active' ELSE 'quarantined' END,
                 discovered_at = excluded.discovered_at, name_hash = excluded.name_hash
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
            item.nameHash,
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

/** Where a listing page ends: the last item it read, in (connection id, key) order. */
export interface CatalogItemPosition {
  connectionId: string;
  key: string;
}

/** One active stored item as a listing page reads it: its position and parsed definition. */
export interface CatalogItemRow<T> extends CatalogItemPosition {
  definition: T;
}

/**
 * One page of the active stored items of one kind on `connectionIds` (the owner's connections the
 * caller may see), in (connection id, key) order, starting after `after` (one query, none when no
 * connection is given). Reads at most `limit + 1` rows through the `catalog_items_listing` index,
 * whatever the owner's catalog holds, and parses only the page's rows. The position is compared in
 * SQL only, by the row value `(connection_id, item_key)` in SQLite's BINARY (UTF-8 byte) order, the
 * order the page is sorted in; filtering ids in JavaScript would compare UTF-16 code units, which
 * disagree with it for some non-ASCII text and could skip a connection. `more` tells whether another page follows; a corrupt row is skipped (the next
 * refresh rewrites it) but still moves the position on.
 */
export async function listCatalogItemPage<K extends CatalogItemKind>(
  db: SqlDatabase,
  owner: string,
  kind: K,
  connectionIds: readonly string[],
  after: CatalogItemPosition | null,
  limit: number,
): Promise<{ rows: CatalogItemRow<CatalogItemDefinition<K>>[]; last: CatalogItemPosition | null; more: boolean }> {
  if (connectionIds.length === 0 || limit <= 0) return { rows: [], last: null, more: false };
  const { results } = await db
    .prepare(
      `SELECT connection_id, item_key, definition FROM catalog_items
       WHERE owner = ? AND kind = ? AND state = 'active' AND connection_id IN (SELECT value FROM json_each(?))
         AND (connection_id, item_key) > (?, ?)
       ORDER BY connection_id, item_key LIMIT ?`,
    )
    .bind(owner, kind, JSON.stringify(connectionIds), after?.connectionId ?? '', after?.key ?? '', limit + 1)
    .all<{ connection_id: string; item_key: string; definition: string }>();
  const page = results.slice(0, limit);
  const rows: CatalogItemRow<CatalogItemDefinition<K>>[] = [];
  for (const row of page) {
    try {
      const definition = JSON.parse(row.definition) as CatalogItemDefinition<K>;
      rows.push({ connectionId: row.connection_id, key: row.item_key, definition });
    } catch {
      // A corrupt row is skipped; the next refresh rewrites it.
    }
  }
  const end = page.at(-1);
  return {
    rows,
    last: end ? { connectionId: end.connection_id, key: end.item_key } : null,
    more: results.length > limit,
  };
}

/**
 * The active stored prompts that could carry a prompt alias: by name on each of `byName`'s
 * connections, and by stored name hash (or a row written before name hashes were stored) on each of
 * `byHash`'s (one query; none when both are empty). Each lookup reads at most one connection's
 * prompts through the primary key, so the rows read are bounded by the lookups, not the catalog.
 */
export async function promptCandidates(
  db: SqlDatabase,
  owner: string,
  byName: ReadonlyArray<readonly [connectionId: string, name: string]>,
  byHash: ReadonlyArray<readonly [connectionId: string, nameHash: string]>,
): Promise<CatalogItemRow<PromptDefinition>[]> {
  if (byName.length === 0 && byHash.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT i.connection_id, i.item_key, i.definition FROM json_each(?) j
       JOIN catalog_items i ON i.connection_id = json_extract(j.value, '$[0]') AND i.kind = 'prompt'
         AND i.item_key = json_extract(j.value, '$[1]')
       WHERE i.owner = ? AND i.state = 'active'
       UNION
       SELECT i.connection_id, i.item_key, i.definition FROM json_each(?) j
       JOIN catalog_items i ON i.connection_id = json_extract(j.value, '$[0]') AND i.kind = 'prompt'
       WHERE i.owner = ? AND i.state = 'active'
         AND (i.name_hash = json_extract(j.value, '$[1]') OR i.name_hash IS NULL)`,
    )
    .bind(JSON.stringify(byName), owner, JSON.stringify(byHash), owner)
    .all<{ connection_id: string; item_key: string; definition: string }>();
  const rows: CatalogItemRow<PromptDefinition>[] = [];
  for (const row of results) {
    try {
      rows.push({
        connectionId: row.connection_id,
        key: row.item_key,
        definition: JSON.parse(row.definition) as PromptDefinition,
      });
    } catch {
      // Skipped like in listing.
    }
  }
  return rows;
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
  /** Set while a manager's connection quarantine holds the item; approving it releases it. */
  hold: 'connection' | null;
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
      // Only a connection quarantine holds an item; there is no per-item quarantine.
      hold: holdOf(row.approved_fingerprint) === 'connection' ? 'connection' : null,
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
  | { ok: false; reason: 'not_found' | 'fingerprint_mismatch'; item?: ManagedCatalogItem };

/**
 * Approve, at their current fingerprint, every item of one connection that was never approved
 * (one query), as turning on the connection's `autoApproveContent` does; a quarantined one becomes
 * active. An item that was approved once and then changed keeps its approved fingerprint and stays
 * quarantined. Returns how many items were approved.
 */
export async function approvePendingCatalogItems(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
): Promise<number> {
  const [written] = await db.batch([approvePendingStatement(db, owner, connectionId)]);
  return batchChanges(written);
}

/** The one statement of {@link approvePendingCatalogItems}, for a caller that batches it with more. */
export function approvePendingStatement(db: SqlDatabase, owner: string, connectionId: string): SqlStatement {
  return db
    .prepare(
      `UPDATE catalog_items SET approved_fingerprint = fingerprint,
         state = CASE WHEN state = 'quarantined' THEN 'active' ELSE state END
       WHERE owner = ? AND connection_id = ? AND approved_fingerprint IS NULL`,
    )
    .bind(owner, connectionId);
}

/** How many of one connection's items were never approved (what {@link approvePendingStatement} approves). */
export async function countPendingCatalogItems(db: SqlDatabase, owner: string, connectionId: string): Promise<number> {
  const row = await db
    .prepare(
      'SELECT COUNT(*) AS n FROM catalog_items WHERE owner = ? AND connection_id = ? AND approved_fingerprint IS NULL',
    )
    .bind(owner, connectionId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Approve the fingerprint a manager reviewed for one of the owner's items, clearing its quarantine
 * (3 queries). A different current fingerprint is refused, and the write itself is bound to the
 * reviewed one, so a refresh racing the approval is never approved blindly: when the write changed
 * no row, the item changed (or left) between the read and the write, and the approval is refused
 * with `fingerprint_mismatch` (or `not_found`) like a stale review. `commit` lets the caller commit
 * audit evidence with the write, guarded on the item being approved at the reviewed fingerprint.
 */
export async function approveCatalogItem(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  kind: CatalogItemKind,
  key: string,
  expectedFingerprint: string,
  commit: ChangeCommit = plainCommit(db),
): Promise<CatalogItemApproval> {
  const current = await managedItem(db, owner, connectionId, kind, key);
  if (!current) return { ok: false, reason: 'not_found' };
  if (current.fingerprint !== expectedFingerprint) return { ok: false, reason: 'fingerprint_mismatch' };
  const match = 'owner = ? AND connection_id = ? AND kind = ? AND item_key = ? AND fingerprint = ?';
  const params = [owner, connectionId, kind, key, expectedFingerprint];
  const [written] = await commit(
    [
      db
        .prepare(
          `UPDATE catalog_items SET approved_fingerprint = fingerprint,
             state = CASE WHEN state = 'quarantined' THEN 'active' ELSE state END
           WHERE ${match}`,
        )
        .bind(...params),
    ],
    {
      guard: {
        sql: `EXISTS (SELECT 1 FROM catalog_items WHERE ${match} AND approved_fingerprint = fingerprint)`,
        params,
      },
      applied: (results) => batchChanges(results[0]) > 0,
      detail: {
        fingerprint: expectedFingerprint,
        state: current.state === 'quarantined' ? 'active' : current.state,
      },
    },
  );
  const item = await managedItem(db, owner, connectionId, kind, key);
  if (!item) return { ok: false, reason: 'not_found' };
  if (batchChanges(written) === 0) return { ok: false, reason: 'fingerprint_mismatch', item };
  return { ok: true, item };
}

/**
 * How many of one connection's listed tools and items a connection quarantine would newly hold (one
 * query): rows not held already (by either marker) and not `stale`. Stale rows get the marker too,
 * but the upstream no longer lists them, so they are not counted.
 */
export async function countUnheldCatalogRows(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
): Promise<{ tools: number; items: number }> {
  const unheld = "(approved_fingerprint IS NULL OR approved_fingerprint NOT IN (?, ?)) AND state <> 'stale'";
  const markers = [HOLD_MARKERS.tool, HOLD_MARKERS.connection];
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM catalog_tools WHERE owner = ? AND connection_id = ? AND ${unheld}) AS tools,
         (SELECT COUNT(*) FROM catalog_items WHERE owner = ? AND connection_id = ? AND ${unheld}) AS items`,
    )
    .bind(owner, connectionId, ...markers, owner, connectionId, ...markers)
    .first<{ tools: number; items: number }>();
  return { tools: row?.tools ?? 0, items: row?.items ?? 0 };
}

/**
 * The statements that quarantine every tool, resource, resource template and prompt of one
 * connection: each approval is replaced by the connection hold, so nothing of it is listed, read or
 * called until a manager approves its reviewed current fingerprint again. For the caller's batch.
 */
export function holdConnectionStatements(db: SqlDatabase, owner: string, connectionId: string): SqlStatement[] {
  const marker = HOLD_MARKERS.connection;
  return [
    db
      .prepare(`UPDATE catalog_tools SET ${HOLD_ASSIGNMENT} WHERE owner = ? AND connection_id = ?`)
      .bind(marker, owner, connectionId),
    db
      .prepare(`UPDATE catalog_items SET ${HOLD_ASSIGNMENT} WHERE owner = ? AND connection_id = ?`)
      .bind(marker, owner, connectionId),
  ];
}
