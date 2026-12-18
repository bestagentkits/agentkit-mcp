import type { UpstreamCredential } from '../upstream/credential.js';
import {
  API_VAULT_LIMITS,
  fillVariables,
  hasControl,
  isGraphqlRequestParameter,
  isReservedHeader,
  type RestEnvironment,
  type RestOperation,
  segmentProblem,
} from './model.js';
import { queryParamKey } from './pagination.js';
import { graphqlBody } from './protocols/graphql.js';

/**
 * Builds the one HTTP request a REST operation call sends (ADR 0033), from the stored operation, the
 * active environment and arguments already validated against the operation's input schema. Nothing
 * here touches the network. The target is fixed by the stored definitions: arguments only fill path
 * segments, query values, declared headers and the JSON body, and can never change the origin or
 * leave the base URL's path prefix. Every refusal names the argument, never its value.
 */

/** The request is refused before anything is sent; `code` is the tool error code the caller sees. */
export class RequestRefusal extends Error {
  override name = 'RequestRefusal';
  constructor(
    readonly code: 'invalid_arguments' | 'invalid_definition' | 'credential_unusable',
    message: string,
  ) {
    super(message);
  }
}

/** What the protocol adapters (ADR 0044) add to a build. */
export interface BuildOptions {
  /** The SHA-256 of a persisted GraphQL document, computed once by the caller. */
  graphqlHash?: string;
  /**
   * Headers a protocol credential sets at send time (a token, a signature, a timestamp): like a
   * credential's own headers, no argument or fixed value may set them.
   */
  protocolHeaders?: readonly string[];
  /** The `oauth` protocol is staged: an `oauth` credential's derived bearer header is sent. */
  allowOAuth?: boolean;
}

export interface BuiltRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: string | null;
  /** Names of the headers carrying the credential, for the SSRF guard's redirect rule. */
  credentialHeaders: string[];
}

/** A header value: visible ASCII, space and tab, as a credential header value must be. */
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

type Scalar = string | number | boolean;

function isScalar(value: unknown): value is Scalar {
  return (
    typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
  );
}

function refuse(message: string): never {
  throw new RequestRefusal('invalid_arguments', message);
}

/** Percent-encode one path segment value after refusing what could escape it. */
function segment(value: unknown, what: string): string {
  if (!isScalar(value)) refuse(`${what} must be a string, number or boolean`);
  const text = String(value);
  const problem = segmentProblem(text);
  if (problem) refuse(`${what} ${problem}`);
  return encodeURIComponent(text);
}

/**
 * The request for `operation` in `environment` with `args`. Order of checks: the path template is
 * filled from path arguments, then environment variables, each value one encoded segment; the
 * resulting URL must keep the base URL's origin and path prefix byte for byte. Query arguments are
 * scalars or lists of scalars. A header argument must be declared, not reserved, not one of the
 * credential's own headers, and free of control characters. The credential is placed last: its
 * headers, or with `credentialQuery` its single `api_key` value as that query parameter, which no
 * argument may also set.
 */
export function buildRestRequest(
  operation: RestOperation,
  environment: RestEnvironment,
  args: Record<string, unknown>,
  credential: UpstreamCredential,
  /** Query parameters of a page other than the first (from the operation's pagination spec). */
  paging: Readonly<Record<string, string>> = {},
  options: BuildOptions = {},
): BuiltRequest {
  const base = new URL(environment.baseUrl);
  const prefix = base.pathname.replace(/\/+$/, '');
  const byName = new Map(operation.parameters.map((parameter) => [parameter.name, parameter]));

  const missing = (name: string): never => {
    throw new RequestRefusal(
      'invalid_definition',
      `The operation names the variable "${name}", which the environment it is sent in does not define`,
    );
  };
  const variable = (name: string): string =>
    Object.hasOwn(environment.variables, name) ? (environment.variables[name] as string) : missing(name);
  // `{{variable}}` references first (environment only), then `{param}` placeholders. Each filled
  // value is one percent-encoded segment piece, so braces in a value can never form a placeholder.
  const referenced = operation.path.replace(/\{\{([^{}]*)\}\}/g, (_match, name: string) =>
    segment(variable(name), `Environment variable "${name}"`),
  );
  const path = referenced.replace(/\{([^{}]*)\}/g, (_match, name: string) => {
    const parameter = byName.get(name);
    if (parameter?.in === 'path') {
      if (!(name in args)) refuse(`Path argument "${name}" is required`);
      return segment(args[name], `Path argument "${name}"`);
    }
    const variable = environment.variables[name];
    if (variable === undefined) {
      throw new RequestRefusal(
        'invalid_definition',
        `The path names "${name}", which is neither a path parameter nor a variable of the active environment`,
      );
    }
    return segment(variable, `Environment variable "${name}"`);
  });
  const href = `${base.origin}${prefix}${path}`;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return refuse('The arguments do not form a valid URL');
  }
  // Defense in depth: the parser must not have normalized anything away (dot segments, case,
  // backslashes), so the request goes exactly to the stored origin under the stored prefix.
  if (url.origin !== base.origin || url.href !== href || !url.pathname.startsWith(`${prefix}/`)) {
    refuse('The arguments would change the destination');
  }

  // A query name an upstream framework may read as the credential's own parameter (another case,
  // or `.`, space or brackets for `_`) could shadow or add to it, so none may be set.
  const credentialKey = environment.credentialQuery === null ? null : queryParamKey(environment.credentialQuery);
  const carriesCredential = (name: string) => credentialKey !== null && queryParamKey(name) === credentialKey;
  const headers = new Headers({ accept: 'application/json, text/plain;q=0.9, */*;q=0.1' });
  const credentialHeaders = [...Object.keys(credential.headers ?? {}), ...(options.protocolHeaders ?? [])];
  const credentialNames = new Set(credentialHeaders.map((name) => name.toLowerCase()));
  // Fixed values of the definition, with their `{{variable}}` references filled. Checked again
  // here, so a row from an older release can never set a reserved or credential header.
  for (const [name, template] of Object.entries(operation.headers ?? {})) {
    if (isReservedHeader(name) || credentialNames.has(name.toLowerCase())) {
      throw new RequestRefusal('invalid_definition', `Header "${name}" cannot be set by the operation`);
    }
    const value = fillVariables(template, environment.variables, missing);
    if (value.length > 4096 || !HEADER_VALUE.test(value)) {
      throw new RequestRefusal('invalid_definition', `Fixed header "${name}" holds a line break or control character`);
    }
    headers.set(name, value);
  }
  for (const [name, template] of Object.entries(operation.query ?? {})) {
    if (carriesCredential(name)) {
      throw new RequestRefusal('invalid_definition', `Query parameter "${name}" carries the credential`);
    }
    const value = fillVariables(template, environment.variables, missing);
    if (hasControl(value)) {
      throw new RequestRefusal('invalid_definition', `Fixed query parameter "${name}" holds a control character`);
    }
    url.searchParams.set(name, value);
  }
  for (const parameter of operation.parameters) {
    if (!(parameter.name in args)) continue;
    const value = args[parameter.name];
    const what = `Argument "${parameter.name}"`;
    if (value === null || value === undefined) continue;
    if (parameter.in === 'query') {
      if (carriesCredential(parameter.name)) {
        throw new RequestRefusal('invalid_definition', `Query parameter "${parameter.name}" carries the credential`);
      }
      const values = Array.isArray(value) ? value : [value];
      for (const entry of values) {
        if (!isScalar(entry)) refuse(`${what} must be a string, number or boolean, or a list of them`);
        const text = String(entry);
        if (hasControl(text)) refuse(`${what} holds a control character`);
        url.searchParams.append(parameter.name, text);
      }
    } else if (parameter.in === 'header') {
      // The definition was checked when stored; checked again, so a row from an older release or a
      // changed reserved list can never set what an argument must not.
      if (isReservedHeader(parameter.name) || credentialNames.has(parameter.name.toLowerCase())) {
        throw new RequestRefusal('invalid_definition', `Header "${parameter.name}" cannot be set by an argument`);
      }
      if (!isScalar(value)) refuse(`${what} must be a string, number or boolean`);
      const text = String(value);
      if (text.length > 4096 || !HEADER_VALUE.test(text)) refuse(`${what} holds a line break or control character`);
      headers.set(parameter.name, text);
    }
  }

  // Paging values (validated by the caller against the operation's pagination spec) replace any
  // value of the same parameter; the credential's own query parameter is never one of them.
  for (const [name, value] of Object.entries(paging)) {
    if (carriesCredential(name)) {
      throw new RequestRefusal('invalid_definition', `Query parameter "${name}" carries the credential`);
    }
    if (hasControl(value) || value.length > 2048) refuse(`Paging value for "${name}" is invalid`);
    url.searchParams.set(name, value);
  }

  let body: string | null = null;
  if (operation.graphql) {
    // The document is the stored one; an argument only fills its variables (ADR 0044). No URL
    // parameter may carry another request beside it, whatever set it (a row stored by an older
    // release, the base URL, a fixed value, an argument or a page).
    for (const name of url.searchParams.keys()) {
      if (isGraphqlRequestParameter(name)) {
        throw new RequestRefusal(
          'invalid_definition',
          `Query parameter "${name}" would carry a GraphQL request outside the stored document`,
        );
      }
    }
    if (operation.graphql.persisted && !options.graphqlHash) {
      throw new RequestRefusal('invalid_definition', 'The persisted GraphQL document has no hash');
    }
    body = graphqlBody(operation.graphql, args.variables, options.graphqlHash ?? null);
    if (new TextEncoder().encode(body).byteLength > API_VAULT_LIMITS.maxRequestBodyBytes) {
      refuse(`The request body exceeds ${API_VAULT_LIMITS.maxRequestBodyBytes} bytes`);
    }
    headers.set('content-type', 'application/json');
  } else if (operation.body && 'body' in args && args.body !== undefined) {
    body = JSON.stringify(args.body);
    if (new TextEncoder().encode(body).byteLength > API_VAULT_LIMITS.maxRequestBodyBytes) {
      refuse(`The request body exceeds ${API_VAULT_LIMITS.maxRequestBodyBytes} bytes`);
    }
    headers.set('content-type', 'application/json');
  }

  if (credential.type === 'oauth' && !options.allowOAuth) {
    throw new RequestRefusal('credential_unusable', 'A REST connection cannot use an OAuth credential');
  }
  if (credential.type === 'protocol') {
    // A protocol credential places nothing here: its adapter derives what it sends at send time.
    if (environment.credentialQuery !== null) {
      throw new RequestRefusal(
        'credential_unusable',
        'The environment sends the credential in a query parameter, which a protocol credential cannot use',
      );
    }
    return { url, method: operation.method, headers, body, credentialHeaders };
  }
  if (environment.credentialQuery !== null) {
    const values = Object.values(credential.headers ?? {});
    if (credential.type !== 'api_key' || values.length !== 1) {
      throw new RequestRefusal(
        'credential_unusable',
        'The environment sends the credential in a query parameter, which needs an api_key credential with one value',
      );
    }
    url.searchParams.set(environment.credentialQuery, values[0] as string);
    return { url, method: operation.method, headers, body, credentialHeaders: [] };
  }
  for (const [name, value] of Object.entries(credential.headers ?? {})) headers.set(name, value);
  return { url, method: operation.method, headers, body, credentialHeaders };
}
