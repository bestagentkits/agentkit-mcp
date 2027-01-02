/**
 * Turns the files of an upload into skills: every folder holding a `SKILL.md` is one skill (the
 * outermost wins). The stored bytes are the uploader's own. Where a `SKILL.md` would be refused by
 * hosts (a name like `ak:cook`, nested `metadata`), only the served copy gets a normalised header.
 */
import { SKILL_LIMITS, skillEntry } from '@modelcontextprotocol/server/ext/skills';
import { parse } from 'yaml';
import type { SkillEntry } from './skill-provider.js';
import type { ArchiveFile } from './upload-archive.js';

export const SKILL_MD = 'SKILL.md';
/** One file must fit a database row as base64. */
export const MAX_UPLOAD_FILE_BYTES = 1_400_000;
export const MAX_UPLOAD_SKILL_FILES = SKILL_LIMITS.files;
/** Small enough that a downloaded skill uploads again, and that one write stays within a Worker. */
export const MAX_UPLOAD_SKILL_BYTES = 8 * (1 << 20);
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;

export interface UploadedPackage {
  /** The folder the skill was found in, as the uploader named it; empty at the archive root. */
  folder: string;
  files: ArchiveFile[];
}

export interface PreparedSkill {
  name: string;
  description: string;
  /** The `version` of the frontmatter or of its `metadata`, when it states one. */
  version: string | null;
  /** The uploader's frontmatter, as parsed. */
  frontmatter: Record<string, unknown>;
  /** What hosts see: the entry, with the digest and size of every served file. */
  entry: SkillEntry;
  files: ArchiveFile[];
}

/** Why one folder is not a usable skill; the message is safe to show. */
export class SkillPackageError extends Error {
  override name = 'SkillPackageError';
}

/** Split an archive's files into skills; files outside every skill folder are left out. */
export function findSkills(files: readonly ArchiveFile[]): UploadedPackage[] {
  const roots = files
    .filter((f) => f.path === SKILL_MD || f.path.endsWith(`/${SKILL_MD}`))
    .map((f) => f.path.slice(0, -SKILL_MD.length))
    .sort((a, b) => a.length - b.length);
  const outer: string[] = [];
  for (const root of roots) if (!outer.some((o) => root.startsWith(o))) outer.push(root);
  return outer.sort().map((root) => ({
    folder: root.replace(/\/$/, ''),
    files: files.filter((f) => f.path.startsWith(root)).map((f) => ({ ...f, path: f.path.slice(root.length) })),
  }));
}

function splitDocument(text: string): { yaml: string; body: string } {
  const clean = text.replace(/^﻿/, '').replaceAll('\r\n', '\n');
  const match = /^---\n([\s\S]*?)\n---[\t ]*(?:\n|$)/.exec(clean);
  if (!match) throw new SkillPackageError('SKILL.md must begin with a "---" header holding name and description');
  return { yaml: match[1] ?? '', body: clean.slice(match[0].length) };
}

function slugName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_NAME)
    .replace(/^-+|-+$/g, '');
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() || undefined : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function frontmatterOf(source: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = parse(source, { maxAliasCount: 20, schema: 'failsafe' });
  } catch {
    throw new SkillPackageError('The header of SKILL.md is not valid YAML');
  }
  if (!isRecord(value)) throw new SkillPackageError('The header of SKILL.md must list name and description');
  // Only plain JSON is kept and shown.
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

/** The uploaded `SKILL.md` with a header hosts accept; the body is unchanged. */
export function servedDocument(served: Record<string, unknown>, source: Uint8Array): Uint8Array {
  const { body } = splitDocument(new TextDecoder().decode(source));
  // JSON strings and objects are valid YAML, which keeps the header unambiguous.
  const header = Object.entries(served).map(([key, value]) =>
    key === 'metadata' && isRecord(value)
      ? `metadata:\n${Object.entries(value)
          .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`)
          .join('\n')}`
      : `${key}: ${JSON.stringify(value)}`,
  );
  return new TextEncoder().encode(`---\n${header.join('\n')}\n---\n${body}`);
}

function normalised(frontmatter: Record<string, unknown>, name: string, description: string) {
  const served: Record<string, unknown> = { name, description: [...description].slice(0, MAX_DESCRIPTION).join('') };
  for (const key of ['license', 'compatibility', 'allowed-tools']) {
    const value = text(frontmatter[key]);
    if (value) served[key] = value.slice(0, 500);
  }
  if (isRecord(frontmatter.metadata)) {
    const entries = Object.entries(frontmatter.metadata).map(([k, v]) => [
      k,
      typeof v === 'string' ? v : JSON.stringify(v),
    ]);
    if (entries.length) served.metadata = Object.fromEntries(entries);
  }
  return served;
}

export async function prepareSkill(pack: UploadedPackage, fallbackName: string): Promise<PreparedSkill> {
  if (pack.files.length > MAX_UPLOAD_SKILL_FILES) {
    throw new SkillPackageError(`A skill holds at most ${MAX_UPLOAD_SKILL_FILES} files`);
  }
  if (pack.files.reduce((n, f) => n + f.bytes.length, 0) > MAX_UPLOAD_SKILL_BYTES) {
    throw new SkillPackageError(`A skill is at most ${MAX_UPLOAD_SKILL_BYTES / (1 << 20)} MiB`);
  }
  const large = pack.files.find((f) => f.oversize);
  if (large) throw new SkillPackageError(`${large.path} is larger than 1.4 MB, the limit for one file`);
  const manifest = pack.files.find((f) => f.path === SKILL_MD);
  if (!manifest) throw new SkillPackageError('SKILL.md is missing');
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(manifest.bytes);
  } catch {
    throw new SkillPackageError('SKILL.md is not valid UTF-8 text');
  }
  const { yaml } = splitDocument(source);
  if (yaml.length > MAX_HEADER_BYTES) throw new SkillPackageError('The header of SKILL.md is too long');
  const frontmatter = frontmatterOf(yaml);
  const name =
    slugName(text(frontmatter.name) ?? '') || slugName(pack.folder.split('/').at(-1) ?? '') || slugName(fallbackName);
  if (!name) throw new SkillPackageError('Give the skill a name in the header of SKILL.md');
  const description = text(frontmatter.description);
  if (!description) throw new SkillPackageError('Add a description to the header of SKILL.md');
  const metadata = isRecord(frontmatter.metadata) ? frontmatter.metadata : {};
  const version = text(frontmatter.version) ?? text(metadata.version) ?? null;

  const files = Object.fromEntries(pack.files.map((f) => [f.path, f.bytes]));
  let entry: SkillEntry;
  try {
    entry = await skillEntry(`uploaded/${name}`, files);
  } catch {
    files[SKILL_MD] = servedDocument(normalised(frontmatter, name, description), manifest.bytes);
    try {
      entry = await skillEntry(`uploaded/${name}`, files);
    } catch {
      throw new SkillPackageError('Hosts cannot read this skill; check the header of SKILL.md');
    }
  }
  return { name, description, version: version?.slice(0, MAX_NAME) ?? null, frontmatter, entry, files: pack.files };
}
