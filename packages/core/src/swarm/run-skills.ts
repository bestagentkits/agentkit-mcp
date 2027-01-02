import { CONTRACT_LIMITS } from '@agentkit-mcp/swarm';
import { holdsObviousSecret } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { hasScope, SCOPES } from '../auth/scopes.js';
import { tokenize } from '../catalog/bm25.js';
import { DEFAULT_DECISION_CONFIG, type DecisionConfig } from '../decisions/decision-config.js';
import { MAX_TASK_CHARS, rankCandidates } from '../decisions/decision-engine.js';
import type { ModuleServices } from '../modules/module.js';
import { logFailure } from '../observability/log-line.js';
import { canonicalJson } from '../policy/canonical-json.js';
import { BUILTIN_SKILL_FILES } from '../skills/builtin-skills.js';
import { createCompositeSkillProvider } from '../skills/composite-skill-provider.js';
import { createStaticSkillProvider, type SkillEntry, type SkillProvider } from '../skills/skill-provider.js';
import { UPLOADED_SKILL_PUBLISHER } from '../skills/uploaded-skills.js';
import { fail, type SwarmResult } from './failure.js';

/**
 * The skills of one run (ADR 0073). Only skills that come with the gateway and those the owner
 * installed in or uploaded to their library can be copied into a run: paid kit skills are commercial content, which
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

/** The owner's library as a run sees it: installed releases, and what they uploaded themselves. */
export function runLibrary(
  services: Pick<ModuleServices, 'skillLibrary' | 'uploadedSkills'>,
): SkillProvider | undefined {
  const installed = services.skillLibrary?.provider;
  const uploaded = services.uploadedSkills?.ownedProvider;
  if (!installed || !uploaded) return installed ?? uploaded;
  const listing = createCompositeSkillProvider({ providers: [installed, uploaded] });
  // By URI, never through a listing: one leaves out installed skills that are not loaded yet. The
  // library refuses the `uploaded` publisher, so the prefix decides.
  const sourceOf = (uri: string) => (uri.startsWith(`skill://${UPLOADED_SKILL_PUBLISHER}/`) ? uploaded : installed);
  return {
    list: (principal) => listing.list(principal),
    get: (uri, principal) => sourceOf(uri).get(uri, principal),
    read: (uri, principal) => sourceOf(uri).read(uri, principal),
  };
}

/**
 * The sources a run may copy skills from; the gateway's own skills win a shared URI. A skill asked for
 * by URI is read from its source directly: a listing leaves out library skills that are not loaded yet.
 */
export async function runSkillSources(library: SkillProvider | undefined): Promise<SkillProvider> {
  const builtin = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
  if (!library) return builtin;
  const listing = createCompositeSkillProvider({ providers: [builtin, library] });
  const bases = (await builtin.list(undefined)).map((entry) => entry.uri.slice(0, -'SKILL.md'.length));
  const sourceOf = (uri: string) => (bases.some((base) => uri.startsWith(base)) ? builtin : library);
  return {
    list: (principal) => listing.list(principal),
    get: (uri, principal) => sourceOf(uri).get(uri, principal),
    read: (uri, principal) => sourceOf(uri).read(uri, principal),
  };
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
  let entry: SkillEntry | undefined;
  try {
    entry = await skills.get(uri, principal);
  } catch (error) {
    logFailure('gateway.swarm', 'skill_read_failed', error);
    return fail('file_not_usable', `The skill ${uri} could not be read completely`);
  }
  if (!entry) {
    return fail(
      'file_not_usable',
      `No skill ${uri} can go into a run. Only skills that come with this gateway and skills you installed or uploaded can; paid kit skills cannot, nor skills an agent wrote. An installed skill that cannot be loaded just now is refused too: try again later`,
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
    let content: Awaited<ReturnType<SkillProvider['read']>>;
    try {
      content = path === null ? undefined : await skills.read(resource, principal);
    } catch (error) {
      logFailure('gateway.swarm', 'skill_read_failed', error);
    }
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

/** Words that can turn a mention into its opposite, in English and Vietnamese. */
const NEGATION =
  /(?<![\p{L}\p{N}])(?:no|not|nor|neither|never|without|avoid|skip|ignore|except|exclude|excluding|instead|rather than|stop|left out|unnecessary|leav(?:e|es|ing)\s(?:[^\n]*?\s)?(?:alone|out)|cannot|dont|doesnt|isnt|wont|cant|không|đừng|chớ|chẳng|chả|chưa|khỏi|tránh|bỏ qua|ngoại trừ|trừ)(?![\p{L}\p{N}])|n't(?!\p{L})/u;

/**
 * Whether the request names the skill: the words of its name stand together as a phrase, and no
 * sentence that holds them also holds a negation. A name of one word is an ordinary word, so it counts
 * only next to the word "skill". Deliberately narrow: a missed skill can be asked for by URI, while
 * one nobody expects reaches the model before its owner sees it.
 */
function named(name: string, task: string): boolean {
  const words = tokenize(name);
  if (words.length === 0) return false;
  const joined = words.join('[\\s_-]+');
  const phrase = words.length > 1 ? joined : `(?:${joined}[\\s-]+skill|(?:skill|kỹ năng)[\\s-]+${joined})`;
  // Not as a part of a longer name, a path or a file name.
  const mention = new RegExp(`(?<![\\p{L}\\p{N}_/.-])${phrase}(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}])`, 'gu');
  const sentences = task
    .normalize('NFC')
    .toLowerCase()
    .replaceAll('’', "'")
    // The full stops of "e.g." and "i.e." end no sentence, nor does a blank line after a colon.
    .split(/(?<!(?<!\p{L})(?:e\.g|i\.e))[.!?;](?=\s|$)|(?<!:\s*)\n[ \t\r]*\n/u);
  const mentioning = sentences.filter((sentence) => sentence.search(mention) >= 0);
  return mentioning.length > 0 && mentioning.every((sentence) => !NEGATION.test(sentence.replace(mention, ' ')));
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
 * The skills a request names, at most as many as a run takes, in the order of the deterministic routing
 * of the Decision Layer: no model is asked. A skill the owner's rules hold down is never taken, nor is
 * one of two skills with the same name. Empty when nothing is clearly meant, and when the caller may
 * not read skills or the sources cannot be read: a run then works without.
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
    const shared = (name: string) => candidates.filter((other) => other.name === name).length > 1;
    const picked = rankCandidates(text, candidates, config, ['skill']).eligible.filter(
      ({ capability, rules }) =>
        rules.reduce((sum, rule) => sum + rule.adjustment, 0) >= 0 &&
        !shared(capability.name) &&
        // The whole request: a negation past the length that is ranked still counts.
        named(capability.name, task),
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
