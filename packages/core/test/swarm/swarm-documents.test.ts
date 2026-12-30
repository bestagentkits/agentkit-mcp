import { DOCUMENTS, type DocumentReader } from '@agentkit-mcp/swarm';
import { exampleAssignment } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../src/artifacts/artifact-service.js';
import { swarmDocuments } from '../../src/swarm/documents.js';
import { digestOf, type SwarmTerms } from '../../src/swarm/terms.js';
import { agent, code, createFilesHarness, task, text, value } from './swarm-harness.js';

const source = text('%PDF-1.7\nsynthetic source\n%%EOF');
const screen = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1);
const jpeg = Uint8Array.of(255, 216, 255, 224);
const ask = (files: string[]) =>
  task('documents', {
    profile: 'coding',
    repository: exampleAssignment('issue').target,
    files,
    fileReading: 'text-v1',
  });
const reader: DocumentReader = {
  extract: async (mediaType) => ({
    version: 'text-v1',
    mediaType,
    ...(mediaType === 'application/pdf'
      ? { pages: ['Setup', 'Build passed'] }
      : { pages: ['Ready to deploy'], pixels: 1024 }),
  }),
};
async function fixture(documentReader: DocumentReader = reader) {
  const h = await createFilesHarness([], [{ do: 'hang' }], { documentReader, maxBytes: 12 * 1024 * 1024 });
  h.link.runtime.web = async () => ({ ok: true, search: null, documentReader: 'text-v1' });
  return h;
}

describe('approved document references', () => {
  it.each([
    ['application/pdf', source],
    ['image/png', screen],
    ['image/jpeg', jpeg],
    ['application/octet-stream', source],
    ['application/octet-stream', screen],
    ['application/octet-stream', jpeg],
  ] as const)('rejects raw documents without consent %#', async (mediaType, bytes) => {
    const extract = vi.fn(reader.extract);
    const h = await fixture({ extract });
    const id = await h.uploaded('file.bin', bytes, mediaType);
    const input = task('plain', { files: [id] });
    expect(code(await h.service.preview(agent(), input))).toBe('file_not_usable');
    expect(code(await h.service.start(agent(), input, 'mcp'))).toBe('file_not_usable');
    expect(extract).not.toHaveBeenCalled();
    expect(h.link.state.submitted).toHaveLength(0);
  });
  it('rejects a raw PDF alongside an opted-in screenshot before transferring either', async () => {
    const h = await fixture();
    const image = await h.uploaded('screen.png', screen, 'image/png');
    const other = await h.uploaded('data.bin', source, 'application/octet-stream');
    expect(code(await h.service.start(agent(), ask([image, other]), 'mcp'))).toBe('file_not_usable');
    expect(h.files.inputs.size).toBe(0);
    expect(h.link.state.submitted).toHaveLength(0);
  });
  it('keeps ordinary UTF-8 files and other formats available without a document reader', async () => {
    const h = await createFilesHarness();
    const files = [
      await h.uploaded('notes.txt', text('Look for %PDF- at the start.')),
      await h.uploaded('main.ts', text('const mark = "✓";'), 'application/octet-stream'),
      await h.uploaded('other.gif', text('GIF89a'), 'image/gif'),
    ];
    await h.started(task('plain', { files }));
    expect(h.link.state.submitted[0]?.inputs?.map((f) => f.mediaType)).toEqual([
      'text/plain',
      'application/octet-stream',
      'image/gif',
    ]);
  });
  it('blocks a raw PDF at handover when replaying a legacy approval without a reader', async () => {
    const h = await createFilesHarness();
    const mediaType = 'application/octet-stream';
    const id = await h.uploaded('data.bin', source, mediaType);
    const input = task('key-1', { files: [id] });
    // An approval from a previous release contains raw file metadata and skips fresh attachment checks.
    await h.approved();
    const [row] = await h.rows<{ terms: string }>('SELECT terms FROM swarm_approvals');
    const terms: SwarmTerms = JSON.parse(row?.terms ?? '');
    terms.files = [{ id, name: 'data.bin', mediaType, bytes: source.length, sha256: await sha256Hex(source) }];
    const digest = await digestOf(input, terms);
    await h.rows('UPDATE swarm_approvals SET terms = ?, terms_digest = ?', JSON.stringify(terms), digest);
    const put = vi.spyOn(h.files, 'putInput');
    const replay = value(await h.service.start(agent(), input, 'mcp'));
    if (replay.status !== 'started') throw new Error('Expected a stored run');
    expect(replay.run).toMatchObject({ state: 'failed', finished: true });
    expect(put).not.toHaveBeenCalled();
    expect(h.link.state.submitted).toHaveLength(0);
    expect(await h.ledger(replay.run.runId)).toMatchObject({ settle: 0, open: 0, unknown: 0 });
  });
  it('moves only cited PDF text and screenshot OCR, then rechecks the source and run', async () => {
    const h = await fixture();
    const id = await h.uploaded('brief.pdf', source, 'application/pdf');
    const other = await h.uploaded('screen.png', screen, 'image/png');
    const input = ask([id, other]);
    const quote = value(await h.service.preview(agent(), input));
    expect(quote.terms.files.map((f) => f.source?.method)).toEqual(['pdf-text', 'screenshot-ocr']);
    const runId = await h.started(input);
    const request = h.link.state.submitted[0];
    if (!request?.inputs) throw Error('no transcript');
    const data = [...(h.files.inputs.get(runId)?.files.values() ?? [])]
      .map((b) => new TextDecoder().decode(b))
      .join('\n');
    expect(data).toContain('{"page":2,"text":"Build passed"}');
    expect(data).toContain('{"screenshot":1,"text":"Ready to deploy"}');
    expect(data).not.toContain('synthetic source');
    const inputs = request.inputs.flatMap(({ id, sha256, source }) => (source ? [{ id, sha256, source }] : []));
    const grant = { runId, owner: request.principal.owner, model: request.model, inputs };
    expect(await swarmDocuments(h.db, grant, h.clock.now)).toBe(true);
    expect(await swarmDocuments(h.db, { ...grant, owner: 'other' }, h.clock.now)).toBe(false);
    expect(await swarmDocuments(h.db, { ...grant, inputs: inputs.slice(0, 1) }, h.clock.now)).toBe(false);
    await h.db.prepare('UPDATE swarm_runs SET withheld=1 WHERE id=?').bind(runId).run();
    expect(await swarmDocuments(h.db, grant, h.clock.now)).toBe(false);
    await h.db.prepare('UPDATE swarm_runs SET withheld=0 WHERE id=?').bind(runId).run();
    await h.db.prepare("UPDATE artifacts SET status='deleted' WHERE id=?").bind(id).run();
    expect(await swarmDocuments(h.db, grant, h.clock.now)).toBe(false);
  });
  it('fails closed for old runtimes, private mode and another owner', async () => {
    const extract = vi.fn(reader.extract);
    const h = await fixture({ extract });
    const id = await h.uploaded('brief.pdf', source, 'application/pdf');
    const input = ask([id]);
    expect((await h.service.preview(agent(), { ...input, privacy: 'private' })).ok).toBe(false);
    expect((await h.service.preview(agent({ subject: 'another-owner' }), input)).ok).toBe(false);
    h.link.runtime.web = async () => ({ ok: true, search: null });
    expect((await h.service.preview(agent(), input)).ok).toBe(false);
    expect(extract).not.toHaveBeenCalled();
  });
  it('blocks document access while the client pauses the run and restores it on resume', async () => {
    const h = await fixture();
    const id = await h.uploaded('brief.pdf', source, 'application/pdf');
    const runId = await h.started(ask([id]));
    const request = h.link.state.submitted[0];
    if (!request?.inputs) throw Error('no transcript');
    const inputs = request.inputs.flatMap(({ id, sha256, source }) => (source ? [{ id, sha256, source }] : []));
    const grant = { runId, owner: request.principal.owner, model: request.model, inputs };
    value(await h.service.control(agent(), runId, { action: 'pause' }));
    expect(await swarmDocuments(h.db, grant, h.clock.now)).toBe(false);
    expect(await swarmDocuments(h.db, { ...grant, reportPause: true }, h.clock.now)).toBe('paused');
    value(await h.service.control(agent(), runId, { action: 'resume' }));
    expect(await swarmDocuments(h.db, grant, h.clock.now)).toBe(true);
  });
  it.each([
    ['application/pdf', '\n'],
    ['image/png', '\t'],
    ['application/pdf', ' '],
  ] as const)('refuses a credential in extracted text before transfer %#', async (mediaType, separator) => {
    const marker = ['ghp', 'x'.repeat(36)].join('_');
    const page = `Heading${separator}${marker}`;
    const pdf = mediaType === 'application/pdf';
    const h = await fixture({
      extract: async () => ({
        version: 'text-v1',
        mediaType,
        ...(pdf ? { pages: ['First page', page] } : { pages: [page], pixels: 1024 }),
      }),
    });
    const id = await h.uploaded(pdf ? 'brief.pdf' : 'screen.png', pdf ? source : screen, mediaType);
    const result = await h.service.preview(agent(), ask([id]));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result).includes(marker)).toBe(false);
    expect(h.files.inputs.size).toBe(0);
    expect(h.link.state.submitted).toHaveLength(0);
  });
  it.each([
    null,
    { pages: Array(21).fill('x') },
    { pages: ['x'], pixels: 12_000_001 },
    { pages: ['x'.repeat(DOCUMENTS.transcriptBytes + 1)] },
    { pages: ['a\n'.repeat(DOCUMENTS.transcriptBytes / 2)] },
    { pages: ['x'], mediaType: 'image/png' },
    { pages: ['x'], chargeMicros: 1 },
  ])('rejects an invalid, encrypted or unavailable extraction %#', async (data) => {
    const h = await fixture({
      extract: async () => data && { version: 'text-v1', mediaType: 'application/pdf', ...data },
    });
    const id = await h.uploaded('brief.pdf', source, 'application/pdf');
    expect((await h.service.preview(agent(), ask([id]))).ok).toBe(false);
    expect(h.link.state.submitted).toHaveLength(0);
  });
  it('rejects an oversized original before opening the reader', async () => {
    const extract = vi.fn(reader.extract);
    const h = await fixture({ extract });
    const bytes = new Uint8Array(DOCUMENTS.bytes + 1);
    bytes.set(source);
    const id = await h.uploaded('huge.pdf', bytes, 'application/pdf');
    expect((await h.service.preview(agent(), ask([id]))).ok).toBe(false);
    expect(extract).not.toHaveBeenCalled();
  });
});
