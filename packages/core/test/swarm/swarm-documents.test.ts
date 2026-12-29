import { DOCUMENTS, type DocumentReader } from '@agentkit-mcp/swarm';
import { exampleAssignment } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it, vi } from 'vitest';
import { swarmDocuments } from '../../src/swarm/documents.js';
import { agent, createFilesHarness, task, text, value } from './swarm-harness.js';

const source = text('%PDF-1.7\nsynthetic source\n%%EOF');
const screen = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1);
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
  it.each([
    null,
    { pages: Array(21).fill('x') },
    { pages: ['x'], pixels: 12_000_001 },
    { pages: ['x'.repeat(DOCUMENTS.transcriptBytes + 1)] },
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
