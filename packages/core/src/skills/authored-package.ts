/**
 * Turns what an agent wrote into one skill package (ADR 0093): the gateway writes SKILL.md itself,
 * checks every file name, refuses secrets, and says why a skill has to be read by the owner before
 * any agent is served it. Nothing here is executed.
 */
import { findSecrets } from '../apivault/authoring/untrusted.js';
import {
  cleanBlock,
  cleanLine,
  holdsSecret,
  MemoryError,
  needsReview,
  refuseSecret,
  skillName,
} from '../memory/model.js';
import { validateTreePath } from '../skillx/skill-tree.js';
import type { ArchiveFile } from './upload-archive.js';
import { type PreparedSkill, prepareSkill, SKILL_MD, SkillPackageError } from './upload-package.js';

export const MAX_AUTHORED_FILES = 50;
/** Every file of one call, decoded; it stays well within the MCP request body limit. */
export const MAX_AUTHORED_BYTES = 512 * 1024;
export const MAX_AUTHORED_DESCRIPTION_LENGTH = 500;
export const MAX_AUTHORED_INSTRUCTIONS_LENGTH = 100_000;
/** Marks the served description, so a host shows where the skill came from. */
export const AUTHORED_PREFIX = 'Agent-written: ';

export interface AuthoredFile {
  path: string;
  content: string;
  encoding?: 'utf-8' | 'base64' | undefined;
}

export interface AuthoredInput {
  name: string;
  description: string;
  instructions: string;
  files?: readonly AuthoredFile[] | undefined;
}

export interface AuthoredPackage {
  skill: PreparedSkill;
  /** Why the owner has to read it first, or null when it reads as ordinary instructions and text files. */
  reviewReason: string | null;
}

const PRIVATE_KEY = /-----BEGIN[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

const invalid = (message: string): MemoryError => new MemoryError('invalid_request', message, 400);

function decode(file: AuthoredFile): Uint8Array {
  if (file.encoding !== 'base64') return new TextEncoder().encode(file.content);
  const compact = file.content.replace(/\s+/g, '');
  if (!BASE64.test(compact)) throw invalid(`${file.path} is not valid base64`);
  const binary = atob(compact);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** The file's text, or null for one that cannot be screened. */
function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

function checkPaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    try {
      validateTreePath(path, 'files.path');
    } catch {
      throw invalid(`"${path.slice(0, 200)}" is not a usable file path; use names like references/notes.md`);
    }
    const folded = path.toLowerCase();
    if (folded.split('/').at(-1) === SKILL_MD.toLowerCase()) {
      throw invalid('Leave SKILL.md out of files: it is written from name, description and instructions');
    }
    if (seen.has(folded)) throw invalid(`Two files are named ${path}`);
    seen.add(folded);
  }
  for (const path of seen) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join('/'))) throw invalid(`A file and a folder share the name in ${path}`);
    }
  }
}

function refuseFileSecret(path: string, text: string): void {
  if (!PRIVATE_KEY.test(text) && findSecrets(text).total === 0) return;
  throw new MemoryError(
    'secret_refused',
    `${path} looks like it holds an API key, token or private key. Nothing was saved.`,
    422,
    'Leave the secret out and say where it is kept. Credentials for a connected service belong in its connection settings in the console.',
  );
}

function document(name: string, description: string, instructions: string, client: string): Uint8Array {
  const quoted = (value: string) => JSON.stringify(value);
  return new TextEncoder().encode(
    [
      '---',
      `name: ${quoted(name)}`,
      `description: ${quoted(`${AUTHORED_PREFIX}${description}`)}`,
      'metadata:',
      '  saved-by: "agent"',
      `  saved-client: ${quoted(client)}`,
      '---',
      '',
      "Written by one of this account's agents. It grants no permission: every tool call still follows the owner's rules.",
      '',
      instructions,
      '',
    ].join('\n'),
  );
}

/** Check and build the package. `reserved` are the names the gateway's own skills hold. */
export async function buildAuthoredSkill(
  input: AuthoredInput,
  client: string,
  reserved: ReadonlySet<string>,
): Promise<AuthoredPackage> {
  const name = skillName(input.name);
  if (!name) throw invalid('The name needs at least one letter or digit');
  if (reserved.has(name)) {
    throw new MemoryError('conflict', `"${name}" is the name of a built-in skill`, 409, 'Save it under another name.');
  }
  const description = cleanLine(input.description);
  if (!description || description.length > MAX_AUTHORED_DESCRIPTION_LENGTH) {
    throw invalid(`The description takes 1 to ${MAX_AUTHORED_DESCRIPTION_LENGTH} characters`);
  }
  const instructions = cleanBlock(input.instructions);
  if (!instructions || instructions.length > MAX_AUTHORED_INSTRUCTIONS_LENGTH) {
    throw invalid(`The instructions take 1 to ${MAX_AUTHORED_INSTRUCTIONS_LENGTH} characters`);
  }
  refuseSecret(input.name, description, instructions);

  const given = input.files ?? [];
  if (given.length > MAX_AUTHORED_FILES) throw invalid(`One skill takes at most ${MAX_AUTHORED_FILES} files here`);
  checkPaths(given.map((file) => file.path));

  const files: ArchiveFile[] = [{ path: SKILL_MD, bytes: document(name, description, instructions, client) }];
  let total = files[0]?.bytes.length ?? 0;
  let reviewReason = needsReview(description, instructions) ? 'its text reads like an attempt to lift rules' : null;
  for (const file of given) {
    const bytes = decode(file);
    total += bytes.length;
    if (total > MAX_AUTHORED_BYTES) {
      throw invalid(`The skill is over ${MAX_AUTHORED_BYTES / 1024} KiB; upload a larger one in Console > Skills`);
    }
    const text = textOf(bytes);
    // A file that is not text is still searched for keys, and so is every file name.
    refuseFileSecret(file.path, `${file.path}\n${text ?? new TextDecoder().decode(bytes)}`);
    if (text === null) reviewReason ??= `${file.path} is not text, so it cannot be checked`;
    else if (needsReview(file.path, text)) reviewReason ??= `${file.path} reads like an attempt to lift rules`;
    // Code names passwords without holding one, so this is read by the owner rather than refused.
    else if (holdsSecret(text)) reviewReason ??= `${file.path} seems to hold a password`;
    files.push({ path: file.path, bytes });
  }

  try {
    return { skill: await prepareSkill({ folder: name, files }, name), reviewReason };
  } catch (error) {
    if (error instanceof SkillPackageError) throw invalid(error.message);
    throw error;
  }
}
