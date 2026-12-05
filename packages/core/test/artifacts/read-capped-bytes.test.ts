import { describe, expect, it } from 'vitest';
import { readCappedBytes } from '../../src/artifacts/artifact-service.js';

const MiB = 1024 * 1024;

/** A PUT whose body yields `chunks`, then stays open until `release` is called. */
function streamingPut(chunks: Uint8Array[], options: { hold?: boolean; contentLength?: number } = {}) {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (options.hold) await held;
      controller.close();
    },
  });
  const headers: Record<string, string> =
    options.contentLength === undefined ? {} : { 'content-length': String(options.contentLength) };
  const request = new Request('https://gw.test/api/v1/artifact-transfers/x', {
    method: 'PUT',
    headers,
    body,
    duplex: 'half',
  } as RequestInit);
  return { request, release };
}

/** `size` bytes of a repeating pattern, so a misplaced chunk changes the result. */
function pattern(size: number, seed: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed) & 0xff);
}

describe('readCappedBytes', () => {
  it('assembles chunks across every growth of its buffer, byte for byte', async () => {
    const chunks = [pattern(1, 1), pattern(70_000, 2), pattern(3, 3), pattern(200_000, 4), pattern(90_000, 5)];
    const expected = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    let at = 0;
    for (const chunk of chunks) {
      expected.set(chunk, at);
      at += chunk.byteLength;
    }
    const exact = await readCappedBytes(streamingPut(chunks).request, expected.byteLength);
    expect(exact).toEqual(expected);
    // The declared size fills the buffer exactly, so no extra copy or slack remains.
    expect(exact?.buffer.byteLength).toBe(expected.byteLength);
    // A shorter body comes back at its own length, for the size check to refuse.
    const short = await readCappedBytes(streamingPut(chunks).request, expected.byteLength + 10);
    expect(short).toEqual(expected);
  });

  it('refuses a body past the limit, declared or streamed', async () => {
    expect(await readCappedBytes(streamingPut([pattern(10, 1)], { contentLength: 11 }).request, 10)).toBeNull();
    expect(await readCappedBytes(streamingPut([pattern(6, 1), pattern(5, 2)]).request, 10)).toBeNull();
    expect(await readCappedBytes(streamingPut([]).request, 10)).toEqual(new Uint8Array(0));
  });

  it('holds memory for the bytes received, not the size each request declares', async () => {
    const declared = 64 * MiB;
    const before = process.memoryUsage().arrayBuffers;
    // Concurrent uploads that each declare 64 MiB, send a few bytes and then stall.
    const stalled = Array.from({ length: 4 }, (_, i) => streamingPut([pattern(16, i)], { hold: true }));
    const reads = stalled.map(({ request }) => readCappedBytes(request, declared));
    // Let every read take its first chunk and size its buffer.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const held = process.memoryUsage().arrayBuffers - before;
    for (const { release } of stalled) release();
    const bodies = await Promise.all(reads);
    expect(bodies.map((body) => body?.byteLength)).toEqual([16, 16, 16, 16]);
    // Each holds its first 64 KiB buffer; allocating the declared sizes would hold 256 MiB.
    expect(held).toBeLessThan(8 * MiB);
  });
});
