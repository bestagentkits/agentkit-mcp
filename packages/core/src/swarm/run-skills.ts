import { CONTRACT_LIMITS } from '@agentkit-mcp/swarm';
import { holdsObviousSecret } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { hasScope, SCOPES } from '../auth/scopes.js';
import { tokenize } from '../catalog/bm25.js';
import { DEFAULT_DECISION_CONFIG, type DecisionConfig } from '../decisions/decision-config.js';
import { MAX_TASK_CHARS, rankCandidates } from '../decisions/decision-engine.js';
import { logFailure } from '../observability/log-line.js';
import { canonicalJson } from '../policy/canonical-json.js';
import { BUILTIN_SKILL_FILES } from '../skills/builtin-skills.js';
import { createCompositeSkillProvider } from '../skills/composite-skill-provider.js';
import { createStaticSkillProvider, type SkillEntry, type SkillProvider } from '../skills/skill-provider.js';
import { fail, type SwarmResult } from './failure.js';

/**
 * The skills of one run (ADR 0073). Only skills that come with the gateway and those the owner
 * installed in their library can be copied into a run: paid kit skills are commercial content, which
 * may reach neither the model provider nor the files of a run, so their source is never asked.
 */
export interface SkillBundle {
  uri: string;
  name: string;
  description: string;
  /** `{ uri, files: { path: text } }` as canonical JSON. */
  bytes: Uint8Array;
  sha256: string;
}

/** How much of the request a skill with a one-word name has to match to count as named. */
const SINGLE_WORD_TERMS = 3;

/** The sources a run may copy skills from; the gateway's own skills win a shared URI. */
export async function runSkillSources(library: SkillProvider | undefined): Promise<SkillProvider> {
  const builtin = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
  return library ? createCompositeSkillProvider({ providers: [builtin, library] }) : builtin;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

async function sha256Of(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The path of a resource inside its skill, or null for one that is not inside it. */
function pathIn(base: string, uri: string): string | null {
  if (!uri.startsWith(base)) return null;
  try {
    return uri.slice(base.length).split('/').map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
}

/** One skill as it is now, read as the caller. Files that are no text are left out. */
export async function bundleSkill(
  skills: SkillProvider,
  principal: Principal,
  uri: string,
): Promise<SwarmResult<SkillBundle>> {
  const entry = await skills.get(uri, principal);
  if (!entry) {
    return fail(
      'file_not_usable',
      `No skill ${uri} can go into a run. Only skills that come with this gateway and skills installed in your library can; paid kit skills cannot`,
    );
  }
  const { name } = entry.frontmatter;
  const refused = (why: string) => fail('file_not_usable', `The skill ${name} ${why}`);
  const base = entry.uri.slice(0, -'SKILL.md'.length);
  const listed = entry.resources === 'dynamic' ? [] : entry.resources.map((resource) => resource.uri);
  const files: Record<string, string> = {};
  let size = 0;
  for (const resource of new Set([entry.uri, ...listed])) {
    const path = pathIn(base, resource);
    const content = path === null ? undefined : await skills.read(resource, principal);
    if (path === null || !content) return refused('could not be read completely');
    size += content.bytes.byteLength;
    if (size > CONTRACT_LIMITS.inputBytes) return refused('is too large for a run');
    let text: string;
    try {
      text = utf8.decode(content.bytes);
    } catch {
      continue;
    }
    if (holdsObviousSecret(text)) {
      return fail('file_holds_secret', `The skill ${name} holds what looks like a credential`);
    }
    files[path] = text;
  }
  const bytes = new TextEncoder().encode(canonicalJson({ uri: entry.uri, files }));
  if (bytes.byteLength > CONTRACT_LIMITS.inputBytes) return refused('is too large for a run');
  const description = entry.frontmatter.description.slice(0, CONTRACT_LIMITS.skillDescriptionChars);
  return { ok: true, value: { uri: entry.uri, name, description, bytes, sha256: await sha256Of(bytes) } };
}

/**
 * Whether the request names the skill: every word of its name is in the request. A name of one word
 * also needs more of the request in the skill's text. Deliberately narrow, so that no run gets a skill
 * nobody would expect.
 */
function named(name: string, task: ReadonlySet<string>, matchedTerms: number): boolean {
  const words = tokenize(name);
  return (
    words.length > 0 && words.every((word) => task.has(word)) && (words.length > 1 || matchedTerms >= SINGLE_WORD_TERMS)
  );
}

const candidateOf = (entry: SkillEntry) => ({
  kind: 'skill' as const,
  id: entry.uri,
  name: entry.frontmatter.name,
  title: null,
  description: entry.frontmatter.description,
  connection: null,
  source: 'skill' as const,
  tags: ['skill'],
  version: null,
  digest: null,
  risk: null,
  approvalRequired: false,
  trust: 'skill_source' as const,
  compatibility: { native: 'resources/read', fallback: 'skills_read' },
  use: { via: 'skills_read', ref: { uri: entry.uri } },
});

/**
 * The skills a request names, by the deterministic routing of the Decision Layer under the owner's
 * preferences: no model is asked. Best first. Empty when nothing is clearly meant, and when the
 * caller may not read skills or the sources cannot be read: a run then works without.
 */
export async function pickSkills(
  skills: SkillProvider,
  principal: Principal,
  task: string,
  config: DecisionConfig = DEFAULT_DECISION_CONFIG,
): Promise<SkillBundle[]> {
  if (!hasScope(principal, SCOPES.skillsRead)) return [];
  try {
    const text = task.slice(0, MAX_TASK_CHARS);
    const candidates = (await skills.list(principal)).map(candidateOf);
    const words = new Set(tokenize(text));
    const picked = rankCandidates(text, candidates, config, ['skill']).eligible.filter(
      ({ capability, score, matchedTerms }) => score > 0 && named(capability.name, words, matchedTerms.length),
    );
    const bundles: SkillBundle[] = [];
    for (const { capability } of picked) {
      if (bundles.length === CONTRACT_LIMITS.skills) break;
      const bundle = await bundleSkill(skills, principal, capability.id);
      if (bundle.ok) bundles.push(bundle.value);
    }
    return bundles;
  } catch (error) {
    logFailure('gateway.swarm', 'skill_pick_failed', error);
    return [];
  }
}
