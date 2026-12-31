import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { InsufficientScopeError } from '../auth/scopes.js';
import type { Principal } from '../auth/verifier.js';
import { requireSkillsReadChallenge, type SkillEntry, type SkillProvider } from '../skills/skill-provider.js';
import { jsonResult, toolError } from './tool-results.js';

/** The skills compatibility tools, for hosts without native Skills over MCP; each needs `skills:read`. */
export const SKILL_COMPAT_TOOL_NAMES = ['skills_search', 'skills_list_available', 'skills_read'] as const;
const [SKILLS_SEARCH, SKILLS_LIST_AVAILABLE, SKILLS_READ] = SKILL_COMPAT_TOOL_NAMES;

const MAX_READ_BYTES = 256 * 1024;

const SkillSummary = z.object({
  uri: z.string(),
  name: z.string(),
  description: z.string(),
  files: z.number().int().describe('Number of files in the skill, or -1 when its content is dynamic'),
});

/** Lower case without diacritics, so "tiến độ" and "tien do" find the same skill. */
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();

/**
 * Words that say nothing about what a person wants, in English and Vietnamese, as `fold` leaves
 * them. A word that folds to the same letters as a useful one stays out: "tôi" is also "tối".
 */
const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    'an and are can did do does for go how in is it my of on or the this to what with you ' +
    'cho co cua de duoc khong la nao nhu the thi va voi'
  ).split(' '),
);

/**
 * Score a skill for a query with a simple token match on name and description. Deterministic, no
 * model. A stop word counts only when it is a word of the skill's name, as in a skill named "go", or
 * when the query has nothing else. A word of two letters counts only as a whole word: "is" and "it"
 * are part of many others. With `loose`, every word counts wherever its letters appear.
 */
export function scoreSkill(entry: SkillEntry, query: string, loose = false): number {
  const words = (text: string) => text.split(/[^\p{L}\p{N}]+/u);
  const all = words(fold(query)).filter((t) => t.length > 1);
  const name = fold(entry.frontmatter.name);
  const nameWords = words(name);
  const telling = all.filter((t) => !STOP_WORDS.has(t) || nameWords.includes(t));
  const terms = telling.length > 0 && !loose ? telling : all;
  if (terms.length === 0) return 0;
  const description = fold(entry.frontmatter.description);
  const has = (text: string, term: string) =>
    loose || term.length > 2 ? text.includes(term) : words(text).includes(term);
  let score = 0;
  for (const term of terms) {
    if (name === term) score += 5;
    else if (has(name, term)) score += 3;
    if (has(description, term)) score += 1;
  }
  return score;
}

function summarize(entry: SkillEntry) {
  return {
    uri: entry.uri,
    name: entry.frontmatter.name,
    description: entry.frontmatter.description,
    files: entry.resources === 'dynamic' ? -1 : entry.resources.length,
  };
}

/** Why some expected skills are not in the answer; absent when nothing is wrong. */
const Notices = z.array(z.string()).optional().describe('Why some skills are missing; tell the user');

/** Run a tool handler, answering a refused scope with the `insufficient_scope` tool error. */
async function scoped(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof InsufficientScopeError) return toolError(error.code, error.message, error.remediation);
    throw error;
  }
}

/**
 * Compatibility tools for hosts without native Skills over MCP support. They read through the
 * same provider and authorization as the native methods; returning instructions here is not
 * native skill activation.
 */
export function registerSkillCompatTools(
  server: McpServer,
  deps: {
    skills: SkillProvider;
    principal: Principal | undefined;
    /** Asked after a listing, so it reports on the sync that listing started. */
    notices?: ((principal: Principal | undefined) => Promise<string[]>) | undefined;
  },
) {
  const { skills, principal } = deps;
  const missing = async () => {
    const notices = (await deps.notices?.(principal)) ?? [];
    return notices.length > 0 ? { notices } : {};
  };
  server.registerTool(
    SKILLS_SEARCH,
    {
      title: 'Search skills',
      // A token without skills:read gets the HTTP 403 scope challenge before the handler runs.
      scopeChallenge: requireSkillsReadChallenge,
      description:
        'Find skills; read one with skills_read.\n\n' +
        'Searches the skills available to you by keywords and returns their URIs. Hosts with native skills support can use skills/list instead.',
      inputSchema: z
        .object({
          query: z.string().min(1).max(200),
          limit: z.number().int().min(1).max(25).default(10),
        })
        .strict(),
      outputSchema: z.object({ results: z.array(SkillSummary.extend({ score: z.number() })), notices: Notices }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit }) =>
      scoped(async () => {
        const entries = await skills.list(principal);
        const rank = (loose: boolean) =>
          entries
            .map((entry) => ({ ...summarize(entry), score: scoreSkill(entry, query, loose) }))
            .filter((r) => r.score > 0)
            .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
            .slice(0, limit);
        const telling = rank(false);
        // Better a loose match than none: "db" is part of "PostgresDB".
        const results = telling.length > 0 ? telling : rank(true);
        return jsonResult({ results, ...(await missing()) });
      }),
  );

  server.registerTool(
    SKILLS_LIST_AVAILABLE,
    {
      title: 'List available skills',
      // A token without skills:read gets the HTTP 403 scope challenge before the handler runs.
      scopeChallenge: requireSkillsReadChallenge,
      description: 'List your skills.\n\nEvery skill you may use, with its URI.',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ skills: z.array(SkillSummary), notices: Notices }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      scoped(async () => {
        const entries = (await skills.list(principal)).map(summarize);
        return jsonResult({ skills: entries, ...(await missing()) });
      }),
  );

  server.registerTool(
    SKILLS_READ,
    {
      title: 'Read a skill file',
      // A token without skills:read gets the HTTP 403 scope challenge before the handler runs.
      scopeChallenge: requireSkillsReadChallenge,
      description:
        'Read one skill file.\n\n' +
        'Returns its text and sha256 digest. ' +
        'Start with the SKILL.md URI from skills_search. Scripts are returned as data and are never executed by the gateway.',
      inputSchema: z
        .object({ uri: z.string().startsWith('skill://').max(1024).describe('skill:// URI of the file') })
        .strict(),
      outputSchema: z.object({
        uri: z.string(),
        mimeType: z.string(),
        digest: z.string(),
        size: z.number().int(),
        text: z.string(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ uri }) =>
      scoped(async () => {
        const file = await skills.read(uri, principal);
        if (!file) {
          return toolError(
            'skill_not_found',
            `No readable skill file at ${uri}`,
            'Find valid URIs with skills_search.',
          );
        }
        if (file.bytes.length > MAX_READ_BYTES) {
          return toolError('file_too_large', `File is ${file.bytes.length} bytes; the limit is ${MAX_READ_BYTES}.`);
        }
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
        } catch {
          return toolError('binary_file', 'This file is binary.', 'Read it with resources/read on a native host.');
        }
        const digest = await sha256Hex(file.bytes);
        return jsonResult({ uri, mimeType: file.mimeType, digest: `sha256:${digest}`, size: file.bytes.length, text });
      }),
  );
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
