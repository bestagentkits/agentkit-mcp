import * as z from 'zod/v4';
import { sourceProvenance } from '../authoring/source-url.js';
import { IMPORT_LIMITS } from '../import/types.js';
import { isCredentialName, looksLikeCredential } from '../literal-secrets.js';

/**
 * Sync sources of REST collections (ADR 0045): the one public document a collection follows. Two
 * kinds, both read with one plain HTTPS GET and no git binary:
 *
 * - `openapi_url`: any public HTTPS URL of an OpenAPI 3.x, Postman v2.1 or collection document;
 * - `git`: one file of a public GitHub or GitLab repository at a ref (a branch, a tag, or a commit id,
 *   which pins it), read from the provider's raw-file endpoint (`raw.githubusercontent.com`, or
 *   `gitlab.com/<project>/-/raw/<ref>/<path>`).
 *
 * A source never carries a credential: a URL with userinfo, a fragment, a query parameter whose name
 * or value looks like a credential, or a path segment that does is refused (`secret_in_url`), since
 * the URL is stored, listed and fetched again. Private documents are out of scope.
 */

export const SYNC_SOURCE_KINDS = ['openapi_url', 'git'] as const;
export type SyncSourceKind = (typeof SYNC_SOURCE_KINDS)[number];
export const GIT_PROVIDERS = ['github', 'gitlab'] as const;
export type GitProvider = (typeof GIT_PROVIDERS)[number];
/** Document formats a source may hold; `auto` detects them. */
export const SYNC_SOURCE_FORMATS = ['auto', 'openapi', 'postman', 'collection'] as const;
export type SyncSourceFormat = (typeof SYNC_SOURCE_FORMATS)[number];

export const SYNC_LIMITS = {
  /** Sources one collection may follow. */
  maxSourcesPerConnection: 5,
  /** Sources across all of an owner's collections. */
  maxSourcesPerOwner: 50,
  minIntervalMinutes: 60,
  maxIntervalMinutes: 7 * 24 * 60,
  defaultIntervalMinutes: 24 * 60,
  /** One fetched document, in bytes: the import's own bound. */
  maxDocumentBytes: IMPORT_LIMITS.maxDocumentBytes,
  /** The wait for one source's answer, body included. */
  fetchTimeoutMs: 15_000,
  /** The secret-free definitions kept per source and per proposal, serialized. */
  maxStoredBytes: 1024 * 1024,
  /** Longest URL stored. */
  maxUrlChars: 2048,
} as const;

const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const GITLAB_PROJECT = /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100}){1,9}$/;
const REF = /^[A-Za-z0-9._/-]{1,200}$/;
const PATH_SEGMENT = /^[A-Za-z0-9._-]{1,200}$/;
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

export const SourceInput = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('openapi_url'),
      url: z.string().max(SYNC_LIMITS.maxUrlChars).describe('Public HTTPS URL of the document; never a credential'),
      format: z.enum(SYNC_SOURCE_FORMATS).optional(),
      intervalMinutes: z
        .number()
        .int()
        .min(SYNC_LIMITS.minIntervalMinutes)
        .max(SYNC_LIMITS.maxIntervalMinutes)
        .optional(),
      enabled: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('git'),
      provider: z.enum(GIT_PROVIDERS),
      repository: z.string().max(400).describe('owner/repo on GitHub, group/.../project on GitLab'),
      ref: z.string().max(200).describe('Branch, tag or commit id; a commit id pins the source'),
      path: z.string().max(1000).describe('Path of the document in the repository'),
      format: z.enum(SYNC_SOURCE_FORMATS).optional(),
      intervalMinutes: z
        .number()
        .int()
        .min(SYNC_LIMITS.minIntervalMinutes)
        .max(SYNC_LIMITS.maxIntervalMinutes)
        .optional(),
      enabled: z.boolean().optional(),
    })
    .strict(),
]);
export type SourceInput = z.infer<typeof SourceInput>;

/** What a validated source stores: the fetch URL and, for `git`, its parts. */
export interface SourceConfig {
  kind: SyncSourceKind;
  url: string;
  format: SyncSourceFormat;
  intervalMinutes: number;
  enabled: boolean;
  git: { provider: GitProvider; repository: string; ref: string; path: string; pinned: boolean } | null;
}

/**
 * Query parameter names that carry a credential in a document URL although the shared rule reads
 * them as ordinary words (an API key as `?key=`, a signed or presigned URL), lower case. A source
 * URL is stored and listed, so it is held to the stricter rule.
 */
const SOURCE_CREDENTIAL_QUERY = new Set([
  'key',
  'sig',
  'signature',
  'code',
  'auth',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'x-goog-credential',
]);

/** A source refused before anything is stored; the message names the field, never its value. */
export class SourceError extends Error {
  override name = 'SourceError';
  constructor(
    readonly code: 'invalid_source' | 'secret_in_url',
    message: string,
  ) {
    super(message);
  }
}

function invalid(message: string): never {
  throw new SourceError('invalid_source', message);
}

function checkSegments(value: string, field: string): void {
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') invalid(`${field} has an empty or dot segment`);
  }
}

/** The fetch URL of a public HTTPS document, refused when any part could hold a credential. */
export function sourceUrl(raw: string, field = 'url'): URL {
  for (const char of raw) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || /\s/.test(char)) invalid(`${field} holds whitespace or a control character`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid(`${field} must be an absolute URL`);
  }
  if (url.protocol !== 'https:') invalid(`${field} must use https`);
  if (url.username || url.password) {
    throw new SourceError('secret_in_url', `${field} must not embed credentials; a source is a public document`);
  }
  if (url.hash || raw.includes('#')) invalid(`${field} must not have a fragment`);
  for (const [name, value] of url.searchParams) {
    if (
      SOURCE_CREDENTIAL_QUERY.has(name.toLowerCase()) ||
      isCredentialName(name) ||
      looksLikeCredential(`${name}=${value}`) ||
      looksLikeCredential(value)
    ) {
      throw new SourceError(
        'secret_in_url',
        `${field} has a query parameter that looks like a credential; a source is a public document`,
      );
    }
  }
  if (sourceProvenance(url, []).removed) {
    throw new SourceError('secret_in_url', `${field} has a path segment that looks like a credential`);
  }
  if (url.href.length > SYNC_LIMITS.maxUrlChars) invalid(`${field} is too long`);
  return url;
}

/** The raw-file URL of a repository document. */
function gitUrl(provider: GitProvider, repository: string, ref: string, path: string): string {
  const pathPart = path.split('/').map(encodeURIComponent).join('/');
  const refPart = ref.split('/').map(encodeURIComponent).join('/');
  if (provider === 'github') return `https://raw.githubusercontent.com/${repository}/${refPart}/${pathPart}`;
  return `https://gitlab.com/${repository}/-/raw/${refPart}/${pathPart}`;
}

/** Validate a source as given; throws {@link SourceError}. */
export function validateSource(input: SourceInput): SourceConfig {
  const format = input.format ?? 'auto';
  const intervalMinutes = input.intervalMinutes ?? SYNC_LIMITS.defaultIntervalMinutes;
  const enabled = input.enabled ?? true;
  if (input.kind === 'openapi_url') {
    return { kind: 'openapi_url', url: sourceUrl(input.url).href, format, intervalMinutes, enabled, git: null };
  }
  const repository = input.repository.replace(/\.git$/, '');
  const pattern = input.provider === 'github' ? GITHUB_REPOSITORY : GITLAB_PROJECT;
  if (!pattern.test(repository)) {
    invalid(
      input.provider === 'github'
        ? 'repository must be owner/repo'
        : 'repository must be the project path, group/project or group/subgroup/project',
    );
  }
  checkSegments(repository, 'repository');
  if (!REF.test(input.ref) || input.ref.startsWith('-') || input.ref.endsWith('.lock')) {
    invalid('ref must be a branch, tag or commit id');
  }
  checkSegments(input.ref, 'ref');
  const path = input.path.replace(/^\/+/, '');
  if (path === '') invalid('path must name a file');
  checkSegments(path, 'path');
  for (const segment of path.split('/')) {
    if (!PATH_SEGMENT.test(segment)) invalid('path segments may hold letters, digits, ".", "_" and "-" only');
  }
  const pinned = COMMIT.test(input.ref);
  // A commit id is long hex, which the credential heuristics flag; it is checked by its pattern
  // instead, and every other part of the URL as usual.
  sourceUrl(gitUrl(input.provider, repository, pinned ? 'commit' : input.ref, path), 'the repository file');
  const url = new URL(gitUrl(input.provider, repository, input.ref, path));
  return {
    kind: 'git',
    url: url.href,
    format,
    intervalMinutes,
    enabled,
    git: { provider: input.provider, repository, ref: input.ref, path, pinned },
  };
}
