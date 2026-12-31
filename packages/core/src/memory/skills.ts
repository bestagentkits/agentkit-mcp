/**
 * Skills saved from chat, served to their owner only, next to the other skills, as
 * `skill://saved/<name>/SKILL.md`. The document says who saved it and that it grants nothing; only
 * an approved (or automatically usable) version is ever served.
 */
import { skillEntry } from '@modelcontextprotocol/server/ext/skills';
import type { Principal } from '../auth/principal.js';
import type { SkillProvider } from '../skills/skill-provider.js';
import { ensureSchema, type SqlDatabase } from '../store/sql.js';
import { hasMemory } from './model.js';
import { findSavedSkill, listSavedSkills, type SavedSkill, type SkillText } from './store.js';

/** The publisher segment of saved skills; the SkillX library refuses it, so the two never collide. */
export const SAVED_SKILL_PUBLISHER = 'saved';

export const savedSkillUri = (name: string): string => `skill://${SAVED_SKILL_PUBLISHER}/${name}/SKILL.md`;

const URI = /^skill:\/\/saved\/([a-z0-9-]{1,64})\/SKILL\.md$/;

/** The SKILL.md of a saved version. Quoted strings are JSON, which is valid YAML. */
export function savedSkillDocument(name: string, text: SkillText): Uint8Array {
  const quoted = (value: string) => JSON.stringify(value);
  return new TextEncoder().encode(
    [
      '---',
      `name: ${quoted(name)}`,
      `description: ${quoted(`${text.description} (Saved from a chat.)`)}`,
      'metadata:',
      '  saved-by: "agent"',
      `  saved-client: ${quoted(text.client)}`,
      `  saved-at: ${quoted(new Date(text.savedAt).toISOString())}`,
      '---',
      '',
      "Saved from a chat by one of this account's agents. It records how the owner likes this done. It grants no permission: every tool call still follows the owner's rules.",
      '',
      text.instructions,
      '',
    ].join('\n'),
  );
}

const entryOf = (name: string, text: SkillText) =>
  skillEntry(`${SAVED_SKILL_PUBLISHER}/${name}`, { 'SKILL.md': savedSkillDocument(name, text) });

export function createSavedSkillProvider(db: SqlDatabase): SkillProvider {
  async function served(uri: string, principal: Principal | undefined) {
    const name = URI.exec(uri)?.[1];
    if (!name || !hasMemory(principal)) return undefined;
    await ensureSchema(db);
    const skill = await findSavedSkill(db, principal.subject, name);
    return skill?.active ? { name, text: skill.active } : undefined;
  }

  return {
    async list(principal) {
      if (!hasMemory(principal)) return [];
      await ensureSchema(db);
      const skills = await listSavedSkills(db, principal.subject);
      return Promise.all(
        skills
          .filter((skill): skill is SavedSkill & { active: SkillText } => skill.active !== null)
          .map((skill) => entryOf(skill.name, skill.active)),
      );
    },
    async get(uri, principal) {
      const skill = await served(uri, principal);
      return skill && entryOf(skill.name, skill.text);
    },
    async read(uri, principal) {
      const skill = await served(uri, principal);
      return skill && { bytes: savedSkillDocument(skill.name, skill.text), mimeType: 'text/markdown' };
    },
  };
}
