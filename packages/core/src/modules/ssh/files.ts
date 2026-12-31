import { inspectContent } from '../../artifacts/content-inspection.js';
import type { Principal } from '../../auth/principal.js';
import { SCOPES } from '../../auth/scopes.js';
import { sha256Hex } from '../../skillx/skill-tree.js';
import { type Ctx, check, fileLimit, type Grant, id, limited, makeId } from './model.js';

interface Stored {
  id: string;
  object_key: string;
  sha: string;
  expires: number;
}
export function encodeFile(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x4000) s += String.fromCharCode(...bytes.subarray(i, i + 0x4000));
  return btoa(s);
}
export async function storeFile(ctx: Ctx, p: Principal, grant: string, data: Uint8Array, jobId: string | null = null) {
  check(ctx.storage, 'artifacts_unavailable', 503);
  check(data.length <= Math.min(fileLimit, ctx.config.artifactsMaxBytes), 'too_large', 413);
  check(inspectContent(data, 'application/octet-stream').verdict === 'accept', 'content_refused');
  const sha256 = await sha256Hex(data),
    artifactId = makeId(),
    objectKey = await sha256Hex(makeId());
  const expiresAt = Date.now() + 3600000;
  const direction = jobId ? 'download' : 'upload';
  if (jobId) {
    // A retry after an interrupted object write or a rolled-back receipt may only
    // finish the same reserved download. Never allocate a second object or extend its lifetime.
    const existing = await ctx.db
      .prepare(`SELECT f.* FROM ssh_files f JOIN ssh_jobs j ON f.job_id=j.id
      JOIN ssh_grants g ON g.id=f.grant_id JOIN ssh_runners r ON r.id=g.runner
      WHERE f.job_id=? AND f.grant_id=? AND f.oauth=? AND f.direction='download' AND f.sha=? AND f.expires>?
      AND j.finished IS NULL AND j.deadline>? AND g.revoked=0 AND g.expires>? AND r.status='active'
      AND NOT EXISTS(SELECT 1 FROM owner_stops WHERE owner=g.owner)`)
      .bind(jobId, grant, p.grantId ?? '', sha256, Date.now(), Date.now(), Date.now())
      .first<Stored>();
    if (existing) {
      await ctx.storage.put(existing.object_key, data, sha256);
      return { artifactId: existing.id, sha256, expiresAt: existing.expires, size: data.length };
    }
  }
  // Reserve before writing, so even an interrupted upload has a cleanup record.
  await ctx.commit(
    p,
    { action: 'ssh.file.reserve', outcome: 'allowed', target: artifactId, detail: { direction, bytes: data.length } },
    ctx.db
      .prepare(`INSERT INTO ssh_files(id,object_key,grant_id,oauth,direction,sha,expires,job_id)
 SELECT ?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM ssh_files WHERE grant_id=? AND expires>?)<32
 AND EXISTS (SELECT 1 FROM ssh_grants g JOIN ssh_runners r ON r.id=g.runner WHERE g.id=? AND g.revoked=0 AND g.expires>? AND r.status='active' AND NOT EXISTS(SELECT 1 FROM owner_stops WHERE owner=g.owner))`)
      .bind(
        artifactId,
        objectKey,
        grant,
        p.grantId ?? '',
        direction,
        sha256,
        expiresAt,
        jobId,
        grant,
        Date.now(),
        grant,
        Date.now(),
      ),
  );
  await ctx.storage.put(objectKey, data, sha256);
  return { artifactId, sha256, expiresAt, size: data.length };
}
export async function loadFile(
  ctx: Ctx,
  grant: string,
  oauth: string,
  artifactId: string,
  mode: 'download' | 'upload',
) {
  check(ctx.storage, 'artifacts_unavailable', 503);
  const row = await ctx.db
    .prepare(`SELECT * FROM ssh_files WHERE id=? AND grant_id=? AND oauth=? AND direction=? AND expires>?
 AND (job_id IS NULL OR EXISTS(SELECT 1 FROM ssh_jobs j WHERE j.id=ssh_files.job_id AND j.status='succeeded'))`)
    .bind(artifactId, grant, oauth, mode, Date.now())
    .first<Stored>();
  check(row, 'file_not_found', 404);
  const data = await ctx.storage.read(row.object_key);
  check(data && (await sha256Hex(data)) === row.sha, 'file_integrity_failed', 409);
  return { data, sha256: row.sha };
}
export async function fileRoute(ctx: Ctx, p: Principal, req: Request, artifactId?: string) {
  const grants = await ctx.grants(p);
  if (!artifactId) {
    check(p.scopes.includes(SCOPES.sshWrite), 'insufficient_scope');
    check(req.headers.get('content-type') === 'application/octet-stream', 'invalid_request', 400);
    const g = grants.find((g) => g.target === req.headers.get('x-ssh-target'));
    check(g && JSON.parse(g.rights).write.length, 'path_denied');
    return Response.json(await storeFile(ctx, p, g.id, await limited(req, fileLimit)));
  }
  check(p.scopes.includes(SCOPES.sshExport) && p.scopes.includes(SCOPES.sshRead), 'insufficient_scope');
  const row = await ctx.db
    .prepare('SELECT grant_id FROM ssh_files WHERE id=?')
    .bind(id.parse(artifactId))
    .first<{ grant_id: string }>();
  const g: Grant | undefined = grants.find((g) => g.id === row?.grant_id);
  check(g, 'file_not_found', 404);
  const { data } = await loadFile(ctx, g.id, p.grantId ?? '', artifactId, 'download');
  check(
    (await ctx.grants(p)).some((x) => x.id === g.id),
    'file_not_found',
    404,
  );
  await ctx.commit(
    p,
    { action: 'ssh.file.export', outcome: 'allowed', target: artifactId, detail: { bytes: data.length } },
    ctx.db
      .prepare(`UPDATE ssh_files SET expires=expires WHERE id=? AND expires>? AND EXISTS (
 SELECT 1 FROM ssh_grants g JOIN ssh_runners r ON r.id=g.runner WHERE g.id=ssh_files.grant_id AND g.revoked=0 AND g.expires>? AND r.status='active'
 AND NOT EXISTS(SELECT 1 FROM owner_stops WHERE owner=g.owner))`)
      .bind(artifactId, Date.now(), Date.now()),
  );
  return new Response(new Uint8Array(data), {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}
