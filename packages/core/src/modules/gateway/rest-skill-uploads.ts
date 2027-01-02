/**
 * Uploaded skills (ADR 0092), and the files of any skill in the owner's library. Mounted behind the
 * same gates as the library: `mcp:manage`, and changes need a token without `mcp:invoke`. Everything
 * answers 404 `skill_library_unavailable` while SKILL_LIBRARY_ENABLED is off. File contents go out as
 * JSON or as a sandboxed attachment, never as a document a browser would render from this origin.
 */
import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { contentDisposition } from '../../artifacts/artifact-service.js';
import { type SkillLibrary, SkillLibraryError } from '../../skills/skill-library.js';
import { ArchiveError, writeZip } from '../../skills/upload-archive.js';
import { MAX_UPLOAD_ARCHIVE_BYTES, UploadedSkillError, type UploadedSkills } from '../../skills/uploaded-skills.js';
import type { ModuleServices } from '../module.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  pageParams,
  paginate,
  readBody,
  readCappedBytes,
} from './rest-helpers.js';

export const UploadedSkillPatchBody = z
  .object({ enabled: z.boolean(), revision: z.number().int().min(1).optional() })
  .strict();

/** Largest file shown as content; anything larger is listed and downloaded only. */
const MAX_VIEW_BYTES = 1536 * 1024;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** A file for reading: text as it is, anything else in base64. */
export function fileContent(file: { path: string; size: number; mimeType: string; bytes: Uint8Array }) {
  const { bytes, ...info } = file;
  if (bytes.length > MAX_VIEW_BYTES) return { ...info, encoding: 'none' as const, content: '' };
  if (!bytes.includes(0)) {
    try {
      return { ...info, encoding: 'utf-8' as const, content: utf8.decode(bytes) };
    } catch {
      // Not text.
    }
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { ...info, encoding: 'base64' as const, content: btoa(binary) };
}

function zipResponse(zip: Uint8Array, name: string, format: string | undefined): Response {
  return new Response(zip as Uint8Array<ArrayBuffer>, {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': contentDisposition(`${name}.${format === 'skill' ? 'skill' : 'zip'}`),
      'content-security-policy': "sandbox; default-src 'none'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}

export function registerSkillUploadRoutes(api: Hono<ApiEnv>, services: ModuleServices): void {
  const base = '/skills/uploads';
  const item = `${base}/:name`;
  const release = '/skills/library/:publisher/:slug';

  const unavailable = (c: ApiContext) =>
    apiError(c, 404, 'skill_library_unavailable', 'The skill library is not enabled on this instance');

  async function uploads(
    c: ApiContext,
    work: (store: UploadedSkills, owner: string) => Promise<Response>,
  ): Promise<Response> {
    const store = services.uploadedSkills;
    if (!store) return unavailable(c);
    try {
      return await work(store, c.var.principal.subject);
    } catch (error) {
      if (error instanceof UploadedSkillError) return apiError(c, error.status, error.code, error.message);
      if (error instanceof ArchiveError) {
        return apiError(c, error.code === 'too_large' ? 413 : 400, 'invalid_request', error.message);
      }
      throw error;
    }
  }

  async function installed(
    c: ApiContext,
    work: (library: SkillLibrary, owner: string, identity: string) => Promise<Response>,
  ): Promise<Response> {
    const library = services.skillLibrary;
    if (!library) return unavailable(c);
    const identity = `@${(c.req.param('publisher') ?? '').replace(/^@/, '')}/${c.req.param('slug') ?? ''}`;
    try {
      return await work(library, c.var.principal.subject, identity);
    } catch (error) {
      if (!(error instanceof SkillLibraryError)) throw error;
      return apiError(c, error.status, error.code, error.message);
    }
  }

  const audit = (c: ApiContext, action: string, target: string, detail?: Record<string, string>) =>
    c.var.gateway.audit.record(c.var.principal, { action, outcome: 'success', target, ...(detail ? { detail } : {}) });

  api.get(base, async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    return uploads(c, async (store, owner) => c.json(paginate(await store.list(owner), page)));
  });

  api.post(base, async (c) =>
    uploads(c, async (store, owner) => {
      const zip = await readCappedBytes(c.req.raw, MAX_UPLOAD_ARCHIVE_BYTES);
      if (zip === null) {
        return apiError(c, 413, 'payload_too_large', `An upload is at most ${MAX_UPLOAD_ARCHIVE_BYTES >> 20} MiB`);
      }
      const results = await store.upload(owner, zip, {
        replace: new Set(c.req.queries('replace') ?? []),
        fileName: (c.req.query('file') ?? '').replace(/\.(zip|skill)$/i, '').slice(0, 64),
        stored: (r) => audit(c, 'gateway.skill.upload', `uploaded/${r.name}`, { result: r.status }),
      });
      return c.json({ results });
    }),
  );

  api.get(item, (c) => uploads(c, async (store, owner) => c.json(await store.get(owner, c.req.param('name') ?? ''))));

  api.get(`${item}/file`, (c) =>
    uploads(c, async (store, owner) =>
      c.json(fileContent(await store.file(owner, c.req.param('name') ?? '', c.req.query('path') ?? ''))),
    ),
  );

  api.get(`${item}/archive`, (c) =>
    uploads(c, async (store, owner) => {
      const name = c.req.param('name') ?? '';
      return zipResponse(await store.archive(owner, name), name, c.req.query('format'));
    }),
  );

  api.patch(item, async (c) => {
    const body = await readBody(c, UploadedSkillPatchBody);
    if (body instanceof Response) return body;
    return uploads(c, async (store, owner) => {
      const { kind, clientId } = c.var.principal;
      const skill = await store.setEnabled(owner, c.req.param('name') ?? '', body.enabled, {
        kind,
        clientId,
        revision: body.revision,
      });
      await audit(c, body.enabled ? 'gateway.skill.enable' : 'gateway.skill.disable', `uploaded/${skill.name}`);
      return c.json({ skill });
    });
  });

  api.delete(item, (c) =>
    uploads(c, async (store, owner) => {
      const skill = await store.remove(owner, c.req.param('name') ?? '');
      await audit(c, 'gateway.skill.uninstall', `uploaded/${skill.name}`);
      return c.body(null, 204);
    }),
  );

  api.get(`${release}/files`, (c) =>
    installed(c, async (library, owner, identity) => c.json(await library.detail(owner, identity))),
  );

  api.get(`${release}/file`, (c) =>
    installed(c, async (library, owner, identity) =>
      c.json(fileContent(await library.file(owner, identity, c.req.query('path') ?? ''))),
    ),
  );

  api.get(`${release}/archive`, (c) =>
    installed(c, async (library, owner, identity) => {
      const files = await library.archiveFiles(owner, identity);
      return zipResponse(writeZip(files), identity.split('/')[1] ?? 'skill', c.req.query('format'));
    }),
  );
}
