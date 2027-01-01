import type { CatalogToolRow } from '../policy/evaluate.js';
import { CHANGE_REASONS, type ChangeReason } from './definition-change.js';
import { parseStoredView, type UpstreamToolView } from './upstream-view.js';

/** Catalog row lifecycle. Only `active` tools can be invoked; see `evaluatePolicy`. */
export type CatalogState = 'active' | 'quarantined' | 'stale';

/**
 * Why a manager put a catalog row on hold: its own quarantine (`tool`) or the quarantine of its whole
 * connection (`connection`). Null when no manager put it on hold.
 */
export type CatalogHold = 'tool' | 'connection';

/**
 * The stored approved fingerprint of a row a manager quarantined. Neither value can equal a
 * fingerprint (those start with `sha256:`), so the row stays quarantined through every refresh and
 * is never approved in bulk (`approvePendingStatement` approves only rows never approved); only an
 * approval of the reviewed current fingerprint replaces it.
 */
export const HOLD_MARKERS: Readonly<Record<CatalogHold, string>> = {
  tool: 'hold:tool',
  connection: 'hold:connection',
};

/** The hold an approved-fingerprint column names, or null for a fingerprint or no approval. */
export function holdOf(approvedFingerprint: string | null): CatalogHold | null {
  if (approvedFingerprint === HOLD_MARKERS.tool) return 'tool';
  if (approvedFingerprint === HOLD_MARKERS.connection) return 'connection';
  return null;
}

/** SQL that puts rows on hold: the marker as approval, quarantined unless they already left upstream. */
export const HOLD_ASSIGNMENT =
  "approved_fingerprint = ?, state = CASE WHEN state = 'stale' THEN 'stale' ELSE 'quarantined' END";

/** A tool definition as an upstream lists it (structurally the MCP `Tool`). Untrusted content. */
export interface UpstreamToolDefinition {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: object;
  outputSchema?: object | undefined;
  annotations?: object | undefined;
  _meta?: object | undefined;
}

/**
 * Whether the upstream marked the tool callable only by its own MCP Apps view: `_meta.ui.visibility`
 * is present (not absent or null) and is not an array naming `"model"`. The MCP Apps specification
 * says a host must not list such a tool to the model, and the gateway federates views only for
 * model-visible tools (ADR 0026, Option C), so the catalog never stores it. A malformed visibility counts as app-only rather than as visible.
 * A tool without `_meta.ui.visibility` (visible to the model by default) is unaffected.
 */
export function isAppOnlyTool(tool: unknown): boolean {
  const meta = (tool as { _meta?: unknown } | null | undefined)?._meta;
  if (!meta || typeof meta !== 'object') return false;
  const ui = (meta as { ui?: unknown }).ui;
  if (!ui || typeof ui !== 'object') return false;
  const visibility = (ui as { visibility?: unknown }).visibility;
  if (visibility === undefined || visibility === null) return false;
  return !(Array.isArray(visibility) && visibility.includes('model'));
}

/**
 * A newer definition the upstream lists for a tool that keeps running on its approved one, because the
 * change is compatible (ADR 0054). Only a reviewer sees it: nothing here reaches an agent before a
 * manager approves its fingerprint.
 */
export interface PendingUpdate {
  fingerprint: string;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  annotations: Record<string, unknown> | null;
  risk: string;
  /** When a refresh first saw this definition (Unix ms). */
  seenAt: number;
}

/** {@link PendingUpdate} as `pending_definition` stores it. */
export interface StoredPendingUpdate extends PendingUpdate {
  /** The fingerprint without the view link (`ui_base_fingerprint`), when the tool links a view. */
  baseFingerprint: string | null;
  /** The `JUDGEMENT` of `definition-change.ts` that found it compatible. */
  judgement: number;
}

/** One cached upstream tool of one owner's connection. */
export interface CatalogTool extends CatalogSummary {
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  /** A newer compatible definition waiting for a review that stops nothing; null when there is none. */
  pendingUpdate: StoredPendingUpdate | null;
}

/** A cached tool without its schemas: all that finding, listing and deciding about it takes. */
export interface CatalogSummary {
  connectionId: string;
  owner: string;
  name: string;
  /** Starts at 1 and increments whenever the fingerprint changes. */
  revision: number;
  title: string | null;
  description: string | null;
  annotations: Record<string, unknown> | null;
  /**
   * The allowlisted MCP Apps view link, catalogued only while upstream Apps federation is on and the
   * owner opted the connection in.
   */
  view: UpstreamToolView | null;
  /**
   * Whether the current definition waits for approval only because of its view link: the approved
   * fingerprint is the one the tool has without the link (federation turned on for its connection).
   */
  viewLinkChanged: boolean;
  /**
   * Why the current definition is not compatible with the approved one it replaced: empty when it is
   * (the account reviews every change), null when nothing changed or it is not known.
   */
  changeReasons: ChangeReason[] | null;
  fingerprint: string;
  /** The fingerprint a manager (or the first discovery) approved; null until approved or while on hold. */
  approvedFingerprint: string | null;
  /** Set while a manager's quarantine holds the tool; approving its current fingerprint releases it. */
  hold: CatalogHold | null;
  risk: string;
  state: string;
  enabled: boolean;
  pinned: boolean;
  /** When a refresh last saw the tool upstream (Unix ms). */
  discoveredAt: number;
  /** Calls through the gateway that reached the upstream; shown to the owner. */
  useCount: number;
  /** When the last such call started (Unix ms), or null. */
  lastUsedAt: number | null;
  /** When a call last took long enough to belong in the background (Unix ms), or null. */
  slowAt: number | null;
}

export interface CatalogRow {
  connection_id: string;
  owner: string;
  name: string;
  revision: number;
  title: string | null;
  description: string | null;
  input_schema: string;
  output_schema: string | null;
  annotations: string | null;
  fingerprint: string;
  approved_fingerprint: string | null;
  risk: string;
  state: string;
  enabled: number;
  pinned: number;
  discovered_at: number;
  /** Absent only on a row read before the usage columns were migrated. */
  use_count?: number | null;
  last_used_at?: number | null;
  /** Absent only on a row read before the column was migrated. */
  slow_at?: number | null;
  /** Absent only on a row read before the view column was migrated. */
  ui_view?: string | null;
  /** The fingerprint without the view link, set only with `ui_view`; absent before the migration. */
  ui_base_fingerprint?: string | null;
  /** Absent only on a row read before the columns were migrated. */
  pending_definition?: string | null;
  change_reasons?: string | null;
}

/** Longest tool title (characters) the catalog stores or shows; longer upstream titles are truncated. */
export const MAX_TITLE_CHARS = 200;
/** Longest tool description (characters) the catalog stores or shows; longer ones are truncated. */
export const MAX_DESCRIPTION_CHARS = 4000;
/** Marks text the catalog shortened. */
export const TRUNCATION_MARKER = '…';

/**
 * Cap untrusted upstream text at `max` characters, ending a shortened value with
 * {@link TRUNCATION_MARKER}. Fingerprints hash the full upstream text, so a change past the cap
 * still quarantines the tool.
 */
export function capText(text: string, max: number): string;
export function capText(text: string | null, max: number): string | null;
export function capText(text: string | null, max: number): string | null {
  if (text === null || text.length <= max) return text;
  return `${text.slice(0, max - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
}

/** Upstream tool names the catalog accepts (MCP tool naming guidance). Others are skipped. */
export const TOOL_NAME = /^[A-Za-z0-9_.\-/]{1,128}$/;

function parseObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The waiting definition of a row; null for one that does not run on its approved definition now. */
function pendingOf(row: CatalogRow): StoredPendingUpdate | null {
  if (row.state !== 'active' || row.approved_fingerprint !== row.fingerprint) return null;
  const stored = parseObject(row.pending_definition ?? null) as StoredPendingUpdate | null;
  return stored && typeof stored.fingerprint === 'string' ? stored : null;
}

function changeReasonsOf(row: Omit<CatalogRow, DefinitionColumn>): ChangeReason[] | null {
  if (!row.change_reasons || row.approved_fingerprint === row.fingerprint || holdOf(row.approved_fingerprint)) {
    return null;
  }
  try {
    const stored: unknown = JSON.parse(row.change_reasons);
    return Array.isArray(stored) ? CHANGE_REASONS.filter((reason) => stored.includes(reason)) : null;
  } catch {
    return null;
  }
}

export function toCatalogTool(row: CatalogRow): CatalogTool {
  return {
    ...toCatalogSummary(row),
    inputSchema: parseObject(row.input_schema) ?? {},
    outputSchema: parseObject(row.output_schema),
    pendingUpdate: pendingOf(row),
  };
}

/** The columns that can be large, which {@link toCatalogSummary} does not need. */
export type DefinitionColumn = 'input_schema' | 'output_schema' | 'pending_definition';

export function toCatalogSummary(row: Omit<CatalogRow, DefinitionColumn>): CatalogSummary {
  return {
    connectionId: row.connection_id,
    owner: row.owner,
    name: row.name,
    revision: row.revision,
    title: row.title,
    description: row.description,
    annotations: parseObject(row.annotations),
    view: parseStoredView(row.ui_view),
    viewLinkChanged:
      typeof row.ui_base_fingerprint === 'string' &&
      row.approved_fingerprint === row.ui_base_fingerprint &&
      row.fingerprint !== row.ui_base_fingerprint,
    changeReasons: changeReasonsOf(row),
    fingerprint: row.fingerprint,
    approvedFingerprint: holdOf(row.approved_fingerprint) ? null : row.approved_fingerprint,
    hold: holdOf(row.approved_fingerprint),
    risk: row.risk,
    state: row.state,
    enabled: row.enabled === 1,
    pinned: row.pinned === 1,
    discoveredAt: row.discovered_at,
    useCount: row.use_count ?? 0,
    lastUsedAt: row.last_used_at ?? null,
    slowAt: row.slow_at ?? null,
  };
}

/** The columns `evaluatePolicy` reads, from a catalog tool. */
export function policyRow(tool: CatalogSummary): CatalogToolRow {
  return {
    connection_id: tool.connectionId,
    owner: tool.owner,
    name: tool.name,
    fingerprint: tool.fingerprint,
    approved_fingerprint: tool.approvedFingerprint,
    annotations: tool.annotations ? JSON.stringify(tool.annotations) : null,
    risk: tool.risk,
    state: tool.state,
    enabled: tool.enabled ? 1 : 0,
    discovered_at: tool.discoveredAt,
  };
}

/** Display title: the tool's own title, else the annotations title. */
export function toolTitle(tool: UpstreamToolDefinition): string | null {
  if (typeof tool.title === 'string') return tool.title;
  const title = (tool.annotations as { title?: unknown } | undefined)?.title;
  return typeof title === 'string' ? title : null;
}
