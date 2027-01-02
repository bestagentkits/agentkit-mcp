import { describe, expect, it } from 'vitest';
import { readZip, writeZip } from '../../src/skills/upload-archive.js';
import { findSkills, prepareSkill, type UploadedPackage } from '../../src/skills/upload-package.js';
import { UPLOAD_ARCHIVE_LIMITS } from '../../src/skills/uploaded-skills.js';
import { createLibraryRegistry, PACKAGE } from '../skills/library-registry.js';
import { auditRows, createGatewayHarness } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const encoder = new TextEncoder();
const LIMITS = { maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 1500 };

const zip = (files: Record<string, string | Uint8Array>) =>
  writeZip(
    Object.entries(files).map(([path, value]) => ({
      path,
      bytes: typeof value === 'string' ? encoder.encode(value) : value,
    })),
  );

const skillMd = (name: string, extra = '', body = 'Do the thing.') =>
  `---\nname: ${name}\ndescription: Use for ${name}\n${extra}---\n${body}\n`;

async function setup() {
  const registry = await createLibraryRegistry();
  const h = await createGatewayHarness({ SKILL_LIBRARY_ENABLED: 'true' }, {}, { skillxClient: registry.client });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const upload = async (bytes: Uint8Array, query = '', token = manager) => {
    const res = await h.fetchApp(`https://gw.test/api/v1/skills/uploads${query}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/zip' },
      body: bytes as Uint8Array<ArrayBuffer>,
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  return { ...h, manager, upload };
}

describe('zip reading', () => {
  it('drops archiver noise and refuses unsafe names, bombs and non-zips', async () => {
    const files = await readZip(zip({ 'a/SKILL.md': 'x', '__MACOSX/a/._SKILL.md': 'y', 'a/.DS_Store': 'z' }), LIMITS);
    expect(files.map((f) => f.path)).toEqual(['a/SKILL.md']);
    for (const path of ['../evil', '/abs', 'a/../../b', 'a/con.txt']) {
      await expect(readZip(zip({ [path]: 'x' }), LIMITS), path).rejects.toMatchObject({ code: 'unsafe_path' });
    }
    await expect(readZip(encoder.encode('not a zip at all, sorry'), LIMITS)).rejects.toMatchObject({
      code: 'not_a_zip',
    });
    await expect(readZip(zip({ a: 'x'.repeat(900), b: 'y'.repeat(900) }), LIMITS)).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('counts inflated bytes instead of trusting the declared size', async () => {
    // A deflated entry that declares 10 bytes and unpacks to 100 000.
    const packed = new Blob([new Uint8Array(100_000)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const data = new Uint8Array(await new Response(packed).arrayBuffer());
    const base = zip({ a: data });
    const view = new DataView(base.buffer);
    view.setUint16(8, 8, true);
    const central = base.length - 22 - 46 - 1;
    view.setUint16(central + 10, 8, true);
    view.setUint32(central + 24, 10, true);
    await expect(readZip(base, LIMITS)).resolves.toMatchObject([{ path: 'a', oversize: true }]);
  });
});

describe('uploaded skill bounds', () => {
  const md = (name: string) => encoder.encode(`---\nname: ${name}\ndescription: d\n---\nbody\n`);

  it('refuses only the skill with an oversized file', async () => {
    const files = await readZip(
      zip({ 'a/SKILL.md': md('a'), 'b/SKILL.md': md('b'), 'b/big.bin': new Uint8Array(1_500_000) }),
      UPLOAD_ARCHIVE_LIMITS,
    );
    const [a, b] = findSkills(files);
    await expect(prepareSkill(a as UploadedPackage, 'x')).resolves.toMatchObject({ name: 'a' });
    await expect(prepareSkill(b as UploadedPackage, 'x')).rejects.toThrow('big.bin');
  });
});

describe('uploaded skills API', () => {
  it('adds several skills from one zip, shows their files, and gives them back', async () => {
    const h = await setup();
    const res = await h.upload(
      zip({
        'pack/alpha/SKILL.md': skillMd('alpha', 'version: 1.0\nlicense: MIT\n'),
        'pack/alpha/references/guide.md': '# Guide',
        'pack/alpha/scripts/run.sh': 'echo hi',
        'pack/alpha/assets/logo.png': new Uint8Array([137, 80, 78, 71, 0, 1]),
        'pack/beta/SKILL.md': skillMd('ak:beta', 'metadata:\n  version: "2.1"\n  tags:\n    - one\n'),
        'pack/broken/SKILL.md': 'no header',
        'pack/README.md': 'not a skill',
      }),
    );
    expect(res.status).toBe(200);
    expect(res.json.results).toMatchObject([
      { name: 'alpha', status: 'added' },
      { name: 'ak-beta', status: 'added' },
      { name: 'pack/broken', status: 'refused' },
    ]);

    const listed = await h.api('GET', '/skills/uploads', h.manager);
    expect(listed.json.items).toMatchObject([
      { name: 'ak-beta', version: '2.1', uri: 'skill://uploaded/ak-beta/SKILL.md' },
      { name: 'alpha', version: '1.0', fileCount: 4, metadata: { license: 'MIT' }, enabled: true },
    ]);
    const detail = await h.api('GET', '/skills/uploads/alpha', h.manager);
    expect(detail.json.files.map((f: { path: string }) => f.path)).toEqual([
      'SKILL.md',
      'assets/logo.png',
      'references/guide.md',
      'scripts/run.sh',
    ]);
    const script = await h.api('GET', '/skills/uploads/alpha/file?path=scripts/run.sh', h.manager);
    expect(script.json).toMatchObject({ encoding: 'utf-8', content: 'echo hi' });
    const logo = await h.api('GET', '/skills/uploads/alpha/file?path=assets/logo.png', h.manager);
    expect(logo.json.encoding).toBe('base64');
    expect((await h.api('GET', '/skills/uploads/alpha/file?path=../x', h.manager)).status).toBe(404);

    const download = await h.fetchApp('https://gw.test/api/v1/skills/uploads/alpha/archive?format=skill', {
      headers: { authorization: `Bearer ${h.manager}` },
    });
    expect(download.headers.get('content-disposition')).toContain('alpha.skill');
    expect(download.headers.get('content-security-policy')).toContain('sandbox');
    const packed = new Uint8Array(await download.arrayBuffer());
    // The download uploads again as the same skill.
    expect((await h.upload(packed)).json.results).toEqual([{ name: 'alpha', status: 'unchanged' }]);
    expect((await auditRows(h, 'gateway.skill.upload')).length).toBe(2);
  });

  it('adds at most 50 skills from one upload', async () => {
    const h = await setup();
    const many = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`s${100 + i}/SKILL.md`, skillMd(`s${100 + i}`)]),
    );
    const { results } = (await h.upload(zip(many))).json;
    expect(results.filter((r: { status: string }) => r.status === 'added')).toHaveLength(50);
    expect(results.at(-1)).toMatchObject({ name: 's150', status: 'refused' });
    expect((await h.upload(zip(many))).json.results.at(-1)).toEqual({ name: 's150', status: 'added' });
  });

  it('replaces only when asked, and disables and removes', async () => {
    const h = await setup();
    await h.upload(zip({ 'alpha/SKILL.md': skillMd('alpha') }));
    const changed = zip({ 'alpha/SKILL.md': skillMd('alpha', '', 'Do it differently.') });
    expect((await h.upload(changed)).json.results).toMatchObject([{ name: 'alpha', status: 'exists' }]);
    expect((await h.upload(changed, '?replace=alpha')).json.results).toMatchObject([{ status: 'replaced' }]);
    const off = await h.api('PATCH', '/skills/uploads/alpha', h.manager, { enabled: false });
    expect(off.json.skill).toMatchObject({ enabled: false, revision: 3 });
    expect((await h.api('DELETE', '/skills/uploads/alpha', h.manager)).status).toBe(204);
    expect((await h.api('GET', '/skills/uploads/alpha', h.manager)).status).toBe(404);
  });

  it('keeps uploads to their owner, refuses invoking tokens, and reports bad archives', async () => {
    const h = await setup();
    await h.upload(zip({ 'SKILL.md': skillMd('solo') }));
    const other = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', '/skills/uploads', other)).json.items).toEqual([]);
    expect((await h.api('GET', '/skills/uploads/solo', other)).status).toBe(404);
    expect((await h.api('DELETE', '/skills/uploads/solo', other)).status).toBe(404);
    const agent = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent');
    expect((await h.upload(zip({ 'SKILL.md': skillMd('solo') }), '', agent)).status).toBe(403);
    expect((await h.upload(encoder.encode('plain'))).status).toBe(400);
    expect((await h.upload(zip({ 'readme.md': 'x' }))).json.message).toContain('SKILL.md');
    const reserved = await h.api('POST', '/skills/library', h.manager, { identity: '@uploaded/solo' });
    expect(reserved.status).toBe(400);
  });

  it("serves uploads to the owner's MCP sessions only, with a header hosts accept", async () => {
    const h = await setup();
    await h.upload(zip({ 'x/SKILL.md': skillMd('ak:beta'), 'x/references/a.md': 'ref' }));
    const client = await h.mcp(await h.token('skills:read', 'user-1', 'host'));
    const read = await client.readResource({ uri: 'skill://uploaded/ak-beta/SKILL.md' });
    expect((read.contents[0] as { text: string }).text).toContain('name: "ak-beta"');
    const ref = await client.readResource({ uri: 'skill://uploaded/ak-beta/references/a.md' });
    expect((ref.contents[0] as { text: string }).text).toBe('ref');
    const other = await h.mcp(await h.token('skills:read', 'user-2', 'host'));
    await expect(other.readResource({ uri: 'skill://uploaded/ak-beta/SKILL.md' })).rejects.toThrow();
  });

  it('shows and downloads the files of an installed SkillX package', async () => {
    const h = await setup();
    await h.api('POST', '/skills/library', h.manager, { identity: PACKAGE });
    const listed = await h.api('GET', '/skills/library', h.manager);
    expect(listed.json.items[0].description).toBeTruthy();
    const detail = await h.api('GET', '/skills/library/acme/notes/files', h.manager);
    expect(detail.status).toBe(200);
    expect(detail.json.files.map((f: { path: string }) => f.path)).toContain('SKILL.md');
    const doc = await h.api('GET', '/skills/library/acme/notes/file?path=SKILL.md', h.manager);
    expect(doc.json.content).toContain('name:');
    const download = await h.fetchApp('https://gw.test/api/v1/skills/library/acme/notes/archive', {
      headers: { authorization: `Bearer ${h.manager}` },
    });
    expect(download.status).toBe(200);
    const files = await readZip(new Uint8Array(await download.arrayBuffer()), {
      maxFiles: 100,
      maxFileBytes: 1 << 20,
      maxTotalBytes: 1 << 22,
    });
    expect(files.map((f) => f.path)).toContain('notes/SKILL.md');
  });
});
