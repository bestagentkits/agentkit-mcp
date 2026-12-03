import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { SkillSource } from '@modelcontextprotocol/server/ext/skills';
import { SkillsExtension, skillEntry } from '@modelcontextprotocol/server/ext/skills';
import { hasScope, InsufficientScopeError, SCOPES } from '../auth/scopes.js';
import type { Principal } from '../auth/verifier.js';

export type SkillEntry = Awaited<ReturnType<typeof skillEntry>>;

export interface SkillFileContent {
  bytes: Uint8Array;
  mimeType: string;
}

/**
 * Where skills come from for one caller. Every method receives the caller so a provider can
 * filter by installation, profile, entitlement and policy. Hiding an entry from `list` is never
 * enough: `get` and `read` must refuse it too.
 */
export interface SkillProvider {
  list(principal: Principal | undefined): Promise<SkillEntry[]>;
  get(uri: string, principal: Principal | undefined): Promise<SkillEntry | undefined>;
  read(uri: string, principal: Principal | undefined): Promise<SkillFileContent | undefined>;
}

const MIME_BY_EXT: Record<string, string> = {
  md: 'text/markdown',
  txt: 'text/plain',
  json: 'application/json',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  py: 'text/x-python',
  sh: 'text/x-shellscript',
  js: 'text/javascript',
  ts: 'text/typescript',
  html: 'text/html',
  css: 'text/css',
  svg: 'image/svg+xml',
  png: 'image/png',
};

export function mimeTypeFor(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/** An in-memory provider over a fixed file map (`<skill>/<path>` keys). Same skills for every caller. */
export async function createStaticSkillProvider(
  files: Readonly<Record<string, string | Uint8Array>>,
): Promise<SkillProvider> {
  const encoder = new TextEncoder();
  const bySkill = new Map<string, Record<string, Uint8Array>>();
  for (const [key, value] of Object.entries(files)) {
    const slash = key.indexOf('/');
    if (slash <= 0) throw new Error(`skill file key must be <skill>/<path>: ${key}`);
    const skill = key.slice(0, slash);
    const bucket = bySkill.get(skill) ?? {};
    bucket[key.slice(slash + 1)] = typeof value === 'string' ? encoder.encode(value) : value;
    bySkill.set(skill, bucket);
  }
  const entries: SkillEntry[] = [];
  const contents = new Map<string, SkillFileContent>();
  for (const [skill, skillFiles] of [...bySkill].sort(([a], [b]) => a.localeCompare(b))) {
    const entry = await skillEntry(skill, skillFiles);
    entries.push(entry);
    for (const [path, bytes] of Object.entries(skillFiles)) {
      contents.set(`skill://${skill}/${path}`, { bytes, mimeType: mimeTypeFor(path) });
    }
  }
  const byUri = new Map(entries.map((entry) => [entry.uri, entry]));
  return {
    list: async () => entries,
    get: async (uri) => byUri.get(uri),
    read: async (uri) => contents.get(uri),
  };
}

/** Providers already wrapped by {@link requireSkillsRead}, so wrapping twice is a no-op. */
const GUARDED = new WeakSet<SkillProvider>();

/**
 * Enforces `skills:read` in front of a provider, so every path that reaches skills (native Skills
 * over MCP, resources and the compatibility tools) applies the same rule: an authenticated caller
 * without the scope is refused with {@link InsufficientScopeError} before the provider runs.
 * Anonymous callers pass through; they reach a server only when `AUTH_MODE` allows anonymous access,
 * and the provider decides which public skills they see.
 */
export function requireSkillsRead(provider: SkillProvider): SkillProvider {
  if (GUARDED.has(provider)) return provider;
  const check = (principal: Principal | undefined): void => {
    if (principal && !hasScope(principal, SCOPES.skillsRead)) throw new InsufficientScopeError(SCOPES.skillsRead);
  };
  const guarded: SkillProvider = {
    async list(principal) {
      check(principal);
      return provider.list(principal);
    },
    async get(uri, principal) {
      check(principal);
      return provider.get(uri, principal);
    },
    async read(uri, principal) {
      check(principal);
      return provider.read(uri, principal);
    },
  };
  GUARDED.add(guarded);
  return guarded;
}

/** Names of the compatibility tools that read skills; they share the native methods' scope rule. */
export const SKILL_COMPAT_TOOL_NAMES = ['skills_search', 'skills_list_available', 'skills_read'] as const;

/** Whether a JSON-RPC request reaches skills: native skills methods, skill resources, or compat tools. */
function readsSkills(method: string, params: Record<string, unknown> | undefined): boolean {
  if (method.startsWith('skills/')) return true;
  if (method === 'resources/read') return typeof params?.uri === 'string' && params.uri.startsWith('skill://');
  if (method === 'tools/call') {
    return (SKILL_COMPAT_TOOL_NAMES as readonly unknown[]).includes(params?.name);
  }
  return false;
}

/**
 * The MCP authorization scope challenge for skills: an authenticated request that reaches skills
 * without `skills:read` is answered with HTTP 403 and `WWW-Authenticate: Bearer
 * error="insufficient_scope", scope="skills:read"` before dispatch, so hosts can step up consent.
 * Anonymous requests return `undefined`; the auth gate and `AUTH_MODE` decide those.
 */
export function skillsScopeChallenge(context: {
  request: { method: string; params?: Record<string, unknown> | undefined };
  authInfo?: { scopes: readonly string[] } | undefined;
}): { scopes: [string]; errorDescription: string } | undefined {
  const { request, authInfo } = context;
  if (!authInfo || authInfo.scopes.includes(SCOPES.skillsRead)) return undefined;
  if (!readsSkills(request.method, request.params)) return undefined;
  return { scopes: [SCOPES.skillsRead], errorDescription: `This operation requires the ${SCOPES.skillsRead} scope` };
}

/**
 * Server-defined JSON-RPC error code (implementation range -32000 to -32099) for a refused scope.
 * Over Streamable HTTP the caller normally gets an HTTP 403 scope challenge first (see
 * {@link skillsScopeChallenge}); this code answers transports and paths that cannot challenge.
 */
export const INSUFFICIENT_SCOPE_ERROR_CODE = -32003;

/** A JSON-RPC error for a refused scope, carrying the same `insufficient_scope` code as the REST API. */
function toProtocolError(error: unknown): unknown {
  if (!(error instanceof InsufficientScopeError)) return error;
  return new ProtocolError(INSUFFICIENT_SCOPE_ERROR_CODE, `${error.message}. ${error.remediation}`, {
    error: error.code,
    scope: error.scope,
  });
}

/** Run a provider call, translating a refused scope into a protocol error. */
async function protocolCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toProtocolError(error);
  }
}

const PAGE_SIZE = 50;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Adapt a provider to the SDK's native Skills over MCP extension (SEP-2640). The provider is wrapped
 * in {@link requireSkillsRead}, so an embedder cannot attach skills without the scope rule.
 */
export function createSkillsExtension(skills: SkillProvider, principalFor: (ctx: unknown) => Principal | undefined) {
  const provider = requireSkillsRead(skills);
  const source: SkillSource = {
    async list({ cursor }, ctx) {
      const all = await protocolCall(() => provider.list(principalFor(ctx)));
      const start = cursor === undefined ? 0 : /^\d{1,9}$/.test(cursor) ? Number(cursor) : Number.NaN;
      if (!Number.isInteger(start) || start > all.length) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor; restart listing without one');
      }
      const page = all.slice(start, start + PAGE_SIZE);
      const next = start + PAGE_SIZE;
      return next < all.length ? { skills: page, nextCursor: String(next) } : { skills: page };
    },
    get: (uri, ctx) => protocolCall(() => provider.get(uri, principalFor(ctx))),
    async read(uri, ctx) {
      const file = await protocolCall(() => provider.read(uri, principalFor(ctx)));
      if (!file) return undefined;
      try {
        return { text: utf8.decode(file.bytes), mimeType: file.mimeType };
      } catch {
        return { bytes: file.bytes, mimeType: file.mimeType };
      }
    },
  };
  return new SkillsExtension({ source });
}
