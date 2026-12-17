import { importCurl } from './curl.js';
import { importCollection, importDotenv } from './environment-files.js';
import { importOpenApi } from './openapi.js';
import { importPostman, importPostmanEnvironment } from './postman.js';
import { assertDocumentSize, assertShape, isRecord, parseStructured } from './structured.js';
import { ImportError, type ImportedCollection, type ImportFormat } from './types.js';

/**
 * Parse an import document of any supported format (ADR 0035), detecting the format when asked
 * (`auto`): a `curl` command, KEY=value lines, or a JSON/YAML document recognised by its shape
 * (`openapi`, a Postman `item` list or `values` list, or the gateway's `format` tag). Size and
 * complexity bounds apply before any parsing; nothing is fetched and no script runs.
 */

const DOTENV_LINE = /^\s*(#.*|(export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=.*)?$/;

function detect(value: unknown): ImportFormat {
  if (isRecord(value)) {
    if (typeof value.openapi === 'string') return 'openapi';
    if (value.format === 'agentkit.api-collection/v1') return 'collection';
    if (Array.isArray(value.item)) return 'postman';
    if (Array.isArray(value.values)) return 'postman_environment';
    if (typeof value.swagger === 'string') {
      throw new ImportError('invalid_import', 'Swagger 2.0 is not supported; convert it to OpenAPI 3 first');
    }
  }
  throw new ImportError(
    'invalid_import',
    'The document format was not recognised (OpenAPI 3.x, Postman v2.1 collection or environment, cURL, dotenv, or an agentkit.api-collection/v1 export)',
  );
}

export interface ParseOptions {
  /** The environment a dotenv file or Postman environment fills (default: its own name, or `default`). */
  environmentName?: string;
}

export function parseImport(
  format: ImportFormat | 'auto',
  document: string | Record<string, unknown> | unknown[],
  options: ParseOptions = {},
): ImportedCollection {
  if (typeof document !== 'string') {
    assertDocumentSize(JSON.stringify(document));
    assertShape(document);
  } else assertDocumentSize(document);
  const text = typeof document === 'string' ? document : null;
  let kind = format;
  if (kind === 'auto' && text !== null) {
    const trimmed = text.trimStart();
    const firstLine = text.split(/\r?\n/).find((line) => line.trim() !== '' && !line.trim().startsWith('#')) ?? '';
    if (/^(\$\s+)?curl(\s|$)/.test(firstLine.trim())) kind = 'curl';
    else if (trimmed !== '' && !/^[[{]/.test(trimmed) && text.split(/\r?\n/).every((line) => DOTENV_LINE.test(line))) {
      kind = 'dotenv';
    }
  }
  if (kind === 'curl' || kind === 'dotenv') {
    if (text === null) throw new ImportError('invalid_import', `A ${kind} document must be text`);
    return kind === 'curl' ? importCurl(text) : importDotenv(text, options.environmentName);
  }
  const value = text === null ? document : parseStructured(text);
  if (kind === 'auto') kind = detect(value);
  switch (kind) {
    case 'openapi':
      return importOpenApi(value);
    case 'postman':
      return importPostman(value);
    case 'postman_environment':
      return importPostmanEnvironment(value, options.environmentName);
    default:
      return importCollection(value);
  }
}

export * from './types.js';
