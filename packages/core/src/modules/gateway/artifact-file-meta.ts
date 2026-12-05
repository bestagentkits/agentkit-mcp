import type { McpServer, ServerContext } from '@modelcontextprotocol/server';

/**
 * What a request's client declared for the draft MCP File Transfer extension, the download targets
 * the extension adds to an artifact result, and the extension's advertisement. Kept apart from the
 * upload tool so the artifact tools and the extension registry can use it without depending on that
 * tool.
 */

export const FILES_EXTENSION_ID = 'io.modelcontextprotocol/files';
/** Largest inline `data` accepted, decoded. */
export const MAX_INLINE_BYTES = 256 * 1024;
/** The tools a client without the extension uploads with: reserve a target, PUT the bytes, finalize. */
export const FILE_TRANSFER_COMPAT_TOOL_NAMES = ['artifact_create_upload', 'artifact_finalize'] as const;
const MIN_PROTOCOL_VERSION = '2026-07-28';
const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
/** Revisions of the draft this server understands; a client naming another one is treated as not declaring it. */
const KNOWN_REVISIONS = new Set(['draft']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Advertise the extension on this request's server; the extension registry calls it. */
export function registerFileTransferExtension(server: McpServer, maxBytes: number): void {
  server.server.registerCapabilities({
    extensions: { [FILES_EXTENSION_ID]: { upload: {}, maxInlineBytes: Math.min(MAX_INLINE_BYTES, maxBytes) } },
  });
}

/** What this request's client declared for the extension. */
export function clientFileCapabilities(ctx: ServerContext | undefined): { upload: boolean; download: boolean } {
  const none = { upload: false, download: false };
  const envelope: unknown = ctx?.mcpReq.envelope;
  if (!isRecord(envelope)) return none;
  const version = envelope[PROTOCOL_VERSION_KEY];
  if (typeof version !== 'string' || version < MIN_PROTOCOL_VERSION) return none;
  const capabilities = envelope[CLIENT_CAPABILITIES_KEY];
  const extensions = isRecord(capabilities) ? capabilities.extensions : undefined;
  const files = isRecord(extensions) ? extensions[FILES_EXTENSION_ID] : undefined;
  if (!isRecord(files)) return none;
  if (files.revision !== undefined && !(typeof files.revision === 'string' && KNOWN_REVISIONS.has(files.revision))) {
    return none;
  }
  return { upload: isRecord(files.upload), download: isRecord(files.download) };
}

/**
 * The extension's download targets for an artifact result, for a client that declared `download`:
 * `_meta["io.modelcontextprotocol/files"].downloads`. Undefined otherwise.
 */
export function downloadMeta(
  ctx: ServerContext | undefined,
  view: { filename: string; mimeType: string; size: number; sha256: string | null },
  target: { url: string; headers: Record<string, string>; expiresAt: string },
): Record<string, unknown> | undefined {
  if (!clientFileCapabilities(ctx).download) return undefined;
  return {
    [FILES_EXTENSION_ID]: {
      downloads: [
        {
          name: view.filename,
          mimeType: view.mimeType,
          size: view.size,
          ...(view.sha256 ? { digest: { algorithm: 'sha-256', value: hexToBase64Url(view.sha256) } } : {}),
          url: target.url,
          headers: target.headers,
          credentials: 'omit',
          expiresAt: target.expiresAt,
        },
      ],
    },
  };
}

function hexToBase64Url(hex: string): string {
  const bytes = hex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? [];
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
