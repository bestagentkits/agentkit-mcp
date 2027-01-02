/**
 * Skills a person uploaded (a folder, `.zip` or `.skill`), served to that person only as
 * `skill://uploaded/<name>/SKILL.md`. Nothing in them is ever executed here. Rows key on the token
 * subject, and every statement below binds it.
 */
import type { Principal } from '../auth/verifier.js';
import { sha256Hex } from '../skillx/skill-tree.js';
import { ensureSchema, type SqlDatabase } from '../store/sql.js';
import { mimeTypeFor, type SkillEntry, type SkillFileContent, type SkillProvider } from './skill-provider.js';
import { type ArchiveFile, readZip, writeZip } from './upload-archive.js';
import {
  findSkills,
  MAX_UPLOAD_FILE_BYTES,
  type PreparedSkill,
  prepareSkill,
  SKILL_MD,
  SkillPackageError,
  servedDocument,
  type UploadedPackage,
} from './upload-package.js';

/** The publisher segment of uploaded skills; the SkillX library refuses it, so the two never collide. */
export const UPLOADED_SKILL_PUBLISHER = 'uploaded';

/** Largest upload request. */
export const MAX_UPLOAD_ARCHIVE_BYTES = 10 * (1 << 20);
/** One request's unpacked bounds: they keep a Worker within memory and D1's statements per request. */
export const UPLOAD_ARCHIVE_LIMITS = {
  maxFiles: 600,
  maxFileBytes: MAX_UPLOAD_FILE_BYTES,
  maxTotalBytes: 24 * (1 << 20),
};
/** Most skills one request stores; with the file bound this stays under D1's queries per request. */
export const MAX_SKILLS_PER_UPLOAD = 50;
export const MAX_UPLOADED_SKILLS = 200;
export const MAX_UPLOADED_BYTES_PER_OWNER = 100 * (1 << 20);

export interface UploadedSkillView {
  name: string;
  description: string;
  version: string | null;
  /** Every field of the uploaded SKILL.md header. */
  metadata: Record<string, unknown>;
  /** SHA-256 over the uploaded files, so equal uploads are recognised. */
  digest: string;
  fileCount: number;
  size: number;
  enabled: boolean;
  revision: number;
  uploadedAt: number;
  updatedAt: number;
  /** The skill URI hosts read. */
  uri: string;
}

export interface SkillFileInfo {
  path: string;
  size: number;
  mimeType: string;
}

export type UploadStatus = 'added' | 'replaced' | 'unchanged' | 'exists' | 'refused';

export interface UploadResult {
  /** The skill's name, or the folder it was in when it has none. */
  name: string;
  status: UploadStatus;
  /** Why it was refused, or what to do about an existing skill. */
  message?: string;
}

export class UploadedSkillError extends Error {
  override name = 'UploadedSkillError';
  constructor(
    readonly code: 'invalid_request' | 'not_found' | 'conflict',
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
  }
}

interface SkillRow {
  name: string;
  description: string;
  version: string | null;
  frontmatter: string;
  entry: string;
  digest: string;
  file_count: number;
  size: number;
  enabled: number;
  revision: number;
  uploaded_at: number;
  updated_at: number;
}

const COLUMNS =
  'name, description, version, frontmatter, entry, digest, file_count, size, enabled, revision, uploaded_at, updated_at';

const uriOf = (name: string) => `skill://${UPLOADED_SKILL_PUBLISHER}/${name}/${SKILL_MD}`;
const URI = /^skill:\/\/uploaded\/([a-z0-9-]{1,64})\/(.+)$/;

function viewOf(row: SkillRow): UploadedSkillView {
  return {
    name: row.name,
    description: row.description,
    version: row.version,
    metadata: JSON.parse(row.frontmatter) as Record<string, unknown>,
    digest: row.digest,
    fileCount: Number(row.file_count),
    size: Number(row.size),
    enabled: Number(row.enabled) === 1,
    revision: Number(row.revision),
    uploadedAt: Number(row.uploaded_at),
    updatedAt: Number(row.updated_at),
    uri: uriOf(row.name),
  };
}

/*
 * Bytes are kept as base64 text: D1 passes a BLOB as an array of numbers, which for a few MiB would
 * outgrow a Worker's memory.
 */
function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function decode(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function filesDigest(files: readonly ArchiveFile[]): Promise<{ digest: string; hashes: Map<string, string> }> {
  const hashes = new Map<string, string>();
  for (const file of files) hashes.set(file.path, await sha256Hex(file.bytes));
  const lines = [...hashes].map(([path, hash]) => `${hash} ${path}\n`).sort();
  return { digest: `sha256:${await sha256Hex(lines.join(''))}`, hashes };
}

export interface UploadedSkills {
  /** The provider serving each owner's enabled uploads. */
  provider: SkillProvider;
  list(owner: string): Promise<UploadedSkillView[]>;
  get(owner: string, name: string): Promise<{ skill: UploadedSkillView; files: SkillFileInfo[] }>;
  file(owner: string, name: string, path: string): Promise<SkillFileInfo & { bytes: Uint8Array }>;
  /** The skill as a zip holding its folder, which can be uploaded again. */
  archive(owner: string, name: string): Promise<Uint8Array>;
  /**
   * Add every skill of a zip. A skill that already exists with other content is left alone and
   * answers `exists`, unless `replace` names it.
   */
  upload(
    owner: string,
    zip: Uint8Array,
    options: {
      replace: ReadonlySet<string>;
      fileName: string;
      /** Told of each skill as it is saved, so a request cut short leaves no write unrecorded. */
      stored?: (result: UploadResult) => Promise<void>;
    },
  ): Promise<UploadResult[]>;
  setEnabled(owner: string, name: string, enabled: boolean): Promise<UploadedSkillView>;
  remove(owner: string, name: string): Promise<UploadedSkillView>;
}

export function createUploadedSkills(db: SqlDatabase, options: { now?: () => number } = {}): UploadedSkills {
  const now = options.now ?? Date.now;

  async function rows(owner: string): Promise<SkillRow[]> {
    await ensureSchema(db);
    const { results } = await db
      .prepare(`SELECT ${COLUMNS} FROM skill_uploads WHERE owner = ? ORDER BY name LIMIT ?`)
      .bind(owner, MAX_UPLOADED_SKILLS)
      .all<SkillRow>();
    return results;
  }

  async function row(owner: string, name: string): Promise<SkillRow | null> {
    await ensureSchema(db);
    return db
      .prepare(`SELECT ${COLUMNS} FROM skill_uploads WHERE owner = ? AND name = ?`)
      .bind(owner, name)
      .first<SkillRow>();
  }

  async function required(owner: string, name: string): Promise<SkillRow> {
    const found = await row(owner, name);
    if (!found) throw new UploadedSkillError('not_found', `You have no uploaded skill named ${name}`, 404);
    return found;
  }

  async function content(owner: string, name: string, path: string): Promise<Uint8Array | null> {
    const found = await db
      .prepare('SELECT content FROM skill_upload_files WHERE owner = ? AND name = ? AND path = ?')
      .bind(owner, name, path)
      .first<{ content: string }>();
    return found ? decode(found.content) : null;
  }

  /** One transaction. Without `overwrite`, a skill another request added meanwhile is left as it is. */
  async function store(
    owner: string,
    skill: PreparedSkill,
    digest: string,
    hashes: Map<string, string>,
    overwrite: boolean,
  ): Promise<void> {
    const at = now();
    const size = skill.files.reduce((n, f) => n + f.bytes.length, 0);
    await db.batch([
      db.prepare('DELETE FROM skill_upload_files WHERE owner = ? AND name = ?').bind(owner, skill.name),
      db
        .prepare(
          `INSERT INTO skill_uploads (owner, ${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)${
            overwrite
              ? ` ON CONFLICT (owner, name) DO UPDATE SET description = excluded.description, version = excluded.version,
             frontmatter = excluded.frontmatter, entry = excluded.entry, digest = excluded.digest,
             file_count = excluded.file_count, size = excluded.size, revision = skill_uploads.revision + 1,
             updated_at = excluded.updated_at`
              : ''
          }`,
        )
        .bind(
          owner,
          skill.name,
          skill.description,
          skill.version,
          JSON.stringify(skill.frontmatter),
          JSON.stringify(skill.entry),
          digest,
          skill.files.length,
          size,
          at,
          at,
        ),
      ...skill.files.map((file) =>
        db
          .prepare(
            'INSERT INTO skill_upload_files (owner, name, path, size, sha256, content) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .bind(owner, skill.name, file.path, file.bytes.length, hashes.get(file.path) ?? '', encode(file.bytes)),
      ),
    ]);
  }

  async function add(
    owner: string,
    pack: UploadedPackage,
    fallbackName: string,
    replace: ReadonlySet<string>,
    taken: Set<string>,
    used: { count: number; bytes: number },
    known: ReadonlyMap<string, SkillRow>,
  ): Promise<UploadResult> {
    let skill: PreparedSkill;
    try {
      skill = await prepareSkill(pack, fallbackName);
    } catch (error) {
      if (!(error instanceof SkillPackageError)) throw error;
      return { name: pack.folder || fallbackName, status: 'refused', message: error.message };
    }
    const { name } = skill;
    if (taken.has(name)) {
      return { name, status: 'refused', message: 'Another folder of this upload has the same name' };
    }
    taken.add(name);
    const { digest, hashes } = await filesDigest(skill.files);
    const existing = known.get(name) ?? null;
    if (existing?.digest === digest) return { name, status: 'unchanged' };
    if (existing && !replace.has(name)) {
      return { name, status: 'exists', message: 'You already have a skill with this name' };
    }
    const size = skill.files.reduce((n, f) => n + f.bytes.length, 0);
    if (!existing && used.count >= MAX_UPLOADED_SKILLS) {
      return {
        name,
        status: 'refused',
        message: `You can keep ${MAX_UPLOADED_SKILLS} uploaded skills; remove one first`,
      };
    }
    const bytes = used.bytes - Number(existing?.size ?? 0) + size;
    if (bytes > MAX_UPLOADED_BYTES_PER_OWNER) {
      return { name, status: 'refused', message: 'Your uploaded skills are full; remove one first' };
    }
    try {
      await store(owner, skill, digest, hashes, existing !== null);
    } catch (error) {
      if (!existing && (await row(owner, name))) {
        return { name, status: 'exists', message: 'You already have a skill with this name' };
      }
      console.warn('An uploaded skill could not be saved', error instanceof Error ? error.name : '');
      return { name, status: 'refused', message: 'It could not be saved; try again' };
    }
    used.bytes = bytes;
    if (!existing) used.count++;
    return { name, status: existing ? 'replaced' : 'added' };
  }

  /** The caller's enabled upload a skill URI belongs to; one query. */
  async function serving(uri: string, principal: Principal | undefined) {
    const [, name, path] = URI.exec(uri) ?? [];
    if (!principal || !name || !path) return undefined;
    const found = await row(principal.subject, name);
    if (!found || Number(found.enabled) !== 1) return undefined;
    return { entry: JSON.parse(found.entry) as SkillEntry, name, path, owner: principal.subject };
  }

  const provider: SkillProvider = {
    async list(principal) {
      if (!principal) return [];
      return (await rows(principal.subject))
        .filter((r) => Number(r.enabled) === 1)
        .map((r) => JSON.parse(r.entry) as SkillEntry);
    },
    async get(uri, principal) {
      const found = await serving(uri, principal);
      return found?.entry.uri === uri ? found.entry : undefined;
    },
    async read(uri, principal): Promise<SkillFileContent | undefined> {
      const found = await serving(uri, principal);
      const resources = found && Array.isArray(found.entry.resources) ? found.entry.resources : [];
      const resource = resources.find((r) => r.uri === uri);
      if (!found || !resource) return undefined;
      let path: string;
      try {
        path = found.path.split('/').map(decodeURIComponent).join('/');
      } catch {
        return undefined;
      }
      let bytes = await content(found.owner, found.name, path);
      if (!bytes) return undefined;
      // A SKILL.md hosts would refuse is served with the header recorded in its entry.
      if (path === SKILL_MD && `sha256:${await sha256Hex(bytes)}` !== resource.digest) {
        bytes = servedDocument(found.entry.frontmatter, bytes);
      }
      return { bytes, mimeType: mimeTypeFor(path) };
    },
  };

  async function files(owner: string, name: string): Promise<SkillFileInfo[]> {
    const { results } = await db
      .prepare('SELECT path, size FROM skill_upload_files WHERE owner = ? AND name = ? ORDER BY path')
      .bind(owner, name)
      .all<{ path: string; size: number }>();
    return results.map((f) => ({ path: f.path, size: Number(f.size), mimeType: mimeTypeFor(f.path) }));
  }

  return {
    provider,
    list: async (owner) => (await rows(owner)).map(viewOf),
    async get(owner, name) {
      return { skill: viewOf(await required(owner, name)), files: await files(owner, name) };
    },
    async file(owner, name, path) {
      await required(owner, name);
      const bytes = await content(owner, name, path);
      if (!bytes) throw new UploadedSkillError('not_found', 'The skill has no such file', 404);
      return { path, size: bytes.length, mimeType: mimeTypeFor(path), bytes };
    },
    async archive(owner, name) {
      await required(owner, name);
      const { results } = await db
        .prepare('SELECT path, content FROM skill_upload_files WHERE owner = ? AND name = ? ORDER BY path')
        .bind(owner, name)
        .all<{ path: string; content: string }>();
      return writeZip(results.map((f) => ({ path: `${name}/${f.path}`, bytes: decode(f.content) })));
    },
    async upload(owner, zip, { replace, fileName, stored }) {
      const packs = findSkills(await readZip(zip, UPLOAD_ARCHIVE_LIMITS));
      if (!packs.length) {
        throw new UploadedSkillError(
          'invalid_request',
          'No SKILL.md found. A skill is a folder holding SKILL.md.',
          400,
        );
      }
      const all = await rows(owner);
      const used = { count: all.length, bytes: all.reduce((n, r) => n + Number(r.size), 0) };
      const taken = new Set<string>();
      const results: UploadResult[] = [];
      const known = new Map(all.map((r) => [r.name, r]));
      let saved = 0;
      for (const pack of packs) {
        // Only saves count, so uploading the same zip again reaches the skills left over.
        if (saved >= MAX_SKILLS_PER_UPLOAD) {
          results.push({
            name: pack.folder || fileName,
            status: 'refused',
            message: `One upload adds at most ${MAX_SKILLS_PER_UPLOAD} skills; upload this one again`,
          });
          continue;
        }
        const result = await add(owner, pack, fileName, replace, taken, used, known);
        results.push(result);
        if (result.status === 'added' || result.status === 'replaced') {
          saved++;
          await stored?.(result);
        }
      }
      return results;
    },
    async setEnabled(owner, name, enabled) {
      const found = await required(owner, name);
      if ((Number(found.enabled) === 1) === enabled) return viewOf(found);
      await db
        .prepare(
          'UPDATE skill_uploads SET enabled = ?, revision = revision + 1, updated_at = ? WHERE owner = ? AND name = ?',
        )
        .bind(enabled ? 1 : 0, now(), owner, name)
        .run();
      return viewOf(await required(owner, name));
    },
    async remove(owner, name) {
      const found = await required(owner, name);
      await db.batch([
        db.prepare('DELETE FROM skill_upload_files WHERE owner = ? AND name = ?').bind(owner, name),
        db.prepare('DELETE FROM skill_uploads WHERE owner = ? AND name = ?').bind(owner, name),
      ]);
      return viewOf(found);
    },
  };
}
