import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { DOCUMENTS, type DocumentReader, DocumentType, ExtractionSchema } from '@agentkit-mcp/swarm';

type ParserEnv = { DOCUMENT_PARSERS: { getByName(key: string): DocumentReader } };

/** A service binding on the gateway only. The parser is never a coding workspace. */
export class DocumentExtraction extends WorkerEntrypoint<ParserEnv> implements DocumentReader {
  extract(type: DocumentType, bytes: Uint8Array) {
    return this.env.DOCUMENT_PARSERS.getByName(crypto.randomUUID()).extract(type, bytes);
  }
}

/** A single-use container with no Internet, mounts, saved state or outbound proxy. */
export class DocumentParser extends DurableObject<unknown> implements DocumentReader {
  private used = false;
  async extract(type: DocumentType, bytes: Uint8Array) {
    const box = this.ctx.container;
    if (
      this.used ||
      !box ||
      box.running ||
      !box.images.parser ||
      !DocumentType.safeParse(type).success ||
      !(bytes instanceof Uint8Array) ||
      !bytes.length ||
      bytes.length > DOCUMENTS.bytes
    )
      return null;
    this.used = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      box.start({ image: box.images.parser, enableInternet: false, entrypoint: ['/bin/sleep', '20'] });
      const work = async () => {
        await box.setInactivityTimeout(DOCUMENTS.timeoutMs);
        const { stdout, exitCode } = await box.exec(['/usr/bin/python3', '-I', '/opt/document.py', type], {
          user: 'node',
          cwd: '/tmp',
          env: {},
          stderr: 'ignore',
          stdin: new ReadableStream({
            start(c) {
              c.enqueue(bytes);
              c.close();
            },
          }),
        });
        if (!stdout) return null;
        const output = new Uint8Array(DOCUMENTS.transcriptBytes);
        const reader = stdout.getReader();
        let n = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (n + value.byteLength > output.length) return null;
          output.set(value, n);
          n += value.byteLength;
        }
        if ((await exitCode) !== 0) return null;
        const data = ExtractionSchema.safeParse(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output.subarray(0, n))),
        );
        return data.success && data.data.mediaType === type ? data.data : null;
      };
      return await Promise.race([
        work(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), DOCUMENTS.timeoutMs);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      await box.destroy('document extraction finished');
    }
  }
}
