import type { OperationInput } from '../model.js';

/**
 * What an import produces before anything is validated against a connection (ADR 0035): operation
 * inputs in the stored definition's shape, environments, the credential an API declares (its type
 * and placement, never a value) and every omission. Parsers write messages that name fields,
 * headers, flags and keys, never a value read from the document.
 */

export const IMPORT_FORMATS = ['openapi', 'postman', 'postman_environment', 'curl', 'dotenv', 'collection'] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

/** Why part of a document was not imported, or was imported differently than it was written. */
export const OMISSION_CODES = [
  /** A value that is, or may be, a secret was dropped; supply it as the environment credential. */
  'secret_dropped',
  /** A parameter or header that carries the credential: mapped to the auth declaration, not kept. */
  'credential_parameter',
  /** An auth scheme the gateway cannot send (OAuth flows, digest, cookies, signatures...). */
  'unsupported_auth',
  /** More than one auth scheme: only the first is mapped. */
  'additional_auth_ignored',
  /** A request body that is not JSON (form, multipart, file, GraphQL, XML...): the body is dropped. */
  'non_json_body',
  /** A body schema or JSON sample that could not be expressed; replaced with a plain object. */
  'schema_truncated',
  /** A schema that refers to itself: the recursive part accepts any value. */
  'recursive_schema',
  /** A parameter the gateway cannot send (cookie, non-scalar, content-encoded). */
  'unsupported_parameter',
  /** A header the gateway owns (hop-by-hop, framing, forwarding, content type). */
  'reserved_header',
  /** An HTTP method the gateway never sends (OPTIONS, TRACE, CONNECT...). */
  'unsupported_method',
  /** An operation that failed validation; the message names the field. */
  'invalid_operation',
  /** An environment that failed validation, or a variable that cannot be stored. */
  'invalid_environment',
  'invalid_variable',
  /** An environment without an absolute base URL; supply `environment.baseUrl`. */
  'environment_needs_base_url',
  /** A request to another origin than the collection's base URL. */
  'different_origin',
  /** A pre-request or test script: never executed, never imported. */
  'script_ignored',
  /** A dynamic variable (`{{$guid}}` and the like) that only a client could fill. */
  'dynamic_variable',
  /** A cURL option, OpenAPI feature or Postman setting the import does not carry over. */
  'unsupported_option',
  /** Two operations with one name or route: the later one was renamed or dropped. */
  'duplicate_name',
  'duplicate_route',
  /** An exported value that was redacted (`[redacted]`) and so could not be imported. */
  'redacted_value',
  /** A `{{variable}}` reference that OpenAPI cannot express; written with the active environment's value. */
  'variable_reference',
  /** The credential's placement is unknown to an export (sealed credentials are never opened). */
  'credential_placement_unknown',
  /** An operation detail OpenAPI has no standard field for; carried in an `x-agentkit-*` extension. */
  'extension_only',
  /** Something cut to fit a stored bound (title, description, tag, name). */
  'truncated',
] as const;
export type OmissionCode = (typeof OMISSION_CODES)[number];

export interface Omission {
  code: OmissionCode;
  /** Where in the document (a JSON pointer, a request name, a cURL command number), never a value. */
  at: string;
  message: string;
}

/** The credential an API declares: what kind, and where it goes; never a value. */
export interface ImportedAuth {
  type: 'bearer' | 'basic' | 'api_key';
  /** For `api_key`: a header (the default) or one query parameter. */
  in?: 'header' | 'query';
  /** For `api_key`: the header or query parameter name. */
  name?: string;
}

export interface ImportedEnvironment {
  name: string;
  /** Absent when the document names none (a relative server, a dotenv file without one). */
  baseUrl?: string;
  variables: Record<string, string>;
  /** The query parameter an `api_key` credential goes in, when the document says so. */
  credentialQuery?: string;
}

export interface ImportedCollection {
  format: ImportFormat;
  title?: string;
  operations: OperationInput[];
  environments: ImportedEnvironment[];
  auth: ImportedAuth | null;
  omissions: Omission[];
}

/** A document the import refuses as a whole; nothing is written. Messages never hold a value. */
export class ImportError extends Error {
  override name = 'ImportError';
  constructor(
    readonly code: 'invalid_import' | 'import_too_large' | 'import_too_complex' | 'unsupported_ref',
    message: string,
  ) {
    super(message);
  }
}

/** Bounds on import documents: size and complexity are checked before and while parsing. */
export const IMPORT_LIMITS = {
  /** One import document, in bytes (UTF-8). */
  maxDocumentBytes: 2 * 1024 * 1024,
  /** The whole request body around it (the document plus selections and credentials). */
  maxRequestBytes: 2 * 1024 * 1024 + 64 * 1024,
  /** Nesting of objects and arrays. */
  maxDepth: 64,
  /** Values of every kind in one document. */
  maxNodes: 250_000,
  /** Items of one array, or members of one object. */
  maxCollectionItems: 10_000,
  /** `$ref` hops followed for one value. */
  maxRefDepth: 32,
  /** Values produced by inlining `$ref` targets, over the whole document. */
  maxRefExpansion: 200_000,
  /** Requests of one Postman collection or cURL script. */
  maxRequests: 1000,
  /** Folder nesting of a Postman collection. */
  maxFolderDepth: 16,
  /** Omissions reported; more are counted in the last one. */
  maxOmissions: 500,
} as const;

/** Collects omissions up to the bound, then counts the rest in one closing entry. */
export class Omissions {
  readonly list: Omission[] = [];
  private dropped = 0;
  add(code: OmissionCode, at: string, message: string): void {
    if (this.list.length < IMPORT_LIMITS.maxOmissions) this.list.push({ code, at, message });
    else this.dropped++;
  }
  done(): Omission[] {
    if (this.dropped === 0) return this.list;
    return [...this.list, { code: 'truncated', at: '', message: `${this.dropped} more omissions were not listed` }];
  }
}
