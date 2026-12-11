/**
 * The allowlisted part of an upstream tool's MCP Apps metadata (`_meta.ui`) that the catalog keeps
 * while upstream Apps federation is on for the tool's connection (ADR 0026, Option C): the view's
 * `ui://` URI and, when the upstream set it, the tool's visibility. A tool that links no view keeps
 * its visibility only when it is model-only (`["model"]`), the one value that differs from the
 * default and that a host must enforce (a view may not call such a tool), so every other tool
 * without a view keeps its fingerprint. Every other `_meta.ui` key is dropped. Upstream metadata is
 * untrusted: a link that is malformed or too large is dropped and the tool is catalogued without a
 * view, so a bad link can never break the tool's text and structured result.
 */

/** Largest upstream `_meta.ui` object (UTF-8 bytes of its JSON) the gateway reads, on a tool or a view. */
export const MAX_VIEW_META_BYTES = 16 * 1024;
/** Longest view URI the catalog keeps (characters). */
export const MAX_VIEW_URI_CHARS = 2048;

/** What the catalog keeps of one upstream tool's view link. */
export interface UpstreamToolView {
  /**
   * The upstream's own `ui://` URI of the view; never shown to a host or the model. Absent for a
   * model-only tool that links no view and is catalogued only for its visibility.
   */
  resourceUri?: string;
  /** The upstream's visibility, when it set one; always includes `"model"` for a catalogued tool. */
  visibility?: Array<'model' | 'app'>;
}

const encoder = new TextEncoder();
const VIEW_SCHEME = /^ui:\/\/[^\s]+$/i;
// Characters a URI never carries raw, besides controls and spaces.
const UNSAFE_URI_CHARS = new Set('"<>\\^`{|}');

/** Whether `uri` holds a control character, a space or a character a URI never carries raw. */
function hasUnsafeUriChar(uri: string): boolean {
  for (const char of uri) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || UNSAFE_URI_CHARS.has(char)) return true;
  }
  return false;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether `uri` is a well-formed `ui://` URI the gateway may read from the upstream that linked it. */
export function isValidViewUri(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > MAX_VIEW_URI_CHARS) return false;
  if (!VIEW_SCHEME.test(uri) || hasUnsafeUriChar(uri)) return false;
  try {
    return new URL(uri).protocol === 'ui:';
  } catch {
    return false;
  }
}

/** The UTF-8 size of a value's JSON, or Infinity when it does not serialize. */
export function jsonBytes(value: unknown): number {
  try {
    return encoder.encode(JSON.stringify(value) ?? '').length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * The view link of an upstream tool definition, or null when it has none the gateway accepts:
 * `_meta.ui` must stay within {@link MAX_VIEW_META_BYTES}, a visibility, when set, must be an array
 * of `"model"` and `"app"` (an app-only tool is never catalogued at all, see `isAppOnlyTool`), and
 * `_meta.ui.resourceUri` (or the deprecated `_meta["ui/resourceUri"]` key) must be a well-formed
 * `ui://` URI. Without such a URI only a model-only visibility (`["model"]`) is kept.
 */
export function upstreamToolView(tool: unknown): UpstreamToolView | null {
  const meta = (tool as { _meta?: unknown } | null | undefined)?._meta;
  if (!isRecord(meta)) return null;
  const ui = meta.ui;
  if (ui !== undefined && !isRecord(ui)) return null;
  if (ui !== undefined && jsonBytes(ui) > MAX_VIEW_META_BYTES) return null;
  const raw = ui?.visibility;
  let visibility: Array<'model' | 'app'> | undefined;
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw) || raw.length > 2) return null;
    if (!raw.every((entry) => entry === 'model' || entry === 'app')) return null;
    visibility = [...new Set(raw as Array<'model' | 'app'>)].sort();
  }
  const resourceUri = ui?.resourceUri ?? meta['ui/resourceUri'];
  if (isValidViewUri(resourceUri)) return { resourceUri, ...(visibility ? { visibility } : {}) };
  return visibility && !visibility.includes('app') ? { visibility } : null;
}

/** Whether a view may call the tool: its visibility, when catalogued, includes `"app"` (the default). */
export function appCallable(view: UpstreamToolView | null): boolean {
  return !view?.visibility || view.visibility.includes('app');
}

/** The stored JSON of a view link, or null. */
export function storedView(view: UpstreamToolView | null): string | null {
  return view ? JSON.stringify(view) : null;
}

/** A stored view link read back, or null when the column is empty or no longer valid. */
export function parseStoredView(json: string | null | undefined): UpstreamToolView | null {
  if (!json) return null;
  try {
    return upstreamToolView({ _meta: { ui: JSON.parse(json) } });
  } catch {
    return null;
  }
}
