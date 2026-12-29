/**
 * The console's static files, built by `packages/console` and handed to the gateway by each
 * runtime adapter, so the Worker and Node serve the identical bundle from memory with the same
 * headers. The gateway never reads them from disk or from a CDN.
 */
export interface ConsoleAsset {
  contentType: string;
  body: string;
  /** `base64` for binary files (fonts, images); absent for text. */
  encoding?: 'base64';
}

export interface ConsoleAssets {
  /** The HTML shell served for every console page path. */
  index: string;
  /**
   * Files served under `/console/assets/<name>`. Names carry a content hash, so they are cached as
   * immutable; the shell itself is never cached.
   */
  files: Readonly<Record<string, ConsoleAsset>>;
}

/** File names a console bundle may use: one path segment, no dot segments. */
export const CONSOLE_ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Whether a value has the shape of {@link ConsoleAssets} (adapters load it from a generated module). */
export function isConsoleAssets(value: unknown): value is ConsoleAssets {
  if (typeof value !== 'object' || value === null) return false;
  const { index, files } = value as Record<string, unknown>;
  if (typeof index !== 'string' || typeof files !== 'object' || files === null) return false;
  return Object.entries(files).every(
    ([name, file]) =>
      CONSOLE_ASSET_NAME.test(name) &&
      typeof file === 'object' &&
      file !== null &&
      typeof (file as ConsoleAsset).contentType === 'string' &&
      typeof (file as ConsoleAsset).body === 'string' &&
      ((file as ConsoleAsset).encoding === undefined || (file as ConsoleAsset).encoding === 'base64'),
  );
}
