/**
 * Passes a body on chunk by chunk. A chunk passes only when `take` allows it, `stillOpen` is asked every
 * `everyMs`, and `done` runs once however the stream ends.
 */
export function guarded<Chunk extends Uint8Array>(
  source: ReadableStream<Chunk>,
  rules: {
    take: (bytes: number) => Promise<boolean>;
    stillOpen: () => Promise<boolean>;
    everyMs: number;
    done: () => void;
  },
): ReadableStream<Chunk> {
  const reader = source.getReader();
  let timer: ReturnType<typeof setInterval> | undefined;
  let over = false;
  let fail: (error: Error) => void = () => {};
  const finish = () => {
    if (over) return;
    over = true;
    clearInterval(timer);
    rules.done();
  };
  const cut = (reason: string) => {
    if (over) return;
    finish();
    fail(new Error(reason));
    void reader.cancel().catch(() => {});
  };
  return new ReadableStream<Chunk>({
    start(controller) {
      fail = (error) => controller.error(error);
      timer = setInterval(async () => {
        if (!(await rules.stillOpen())) cut('The preview was closed.');
      }, rules.everyMs);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (over) return;
        if (done) {
          finish();
          controller.close();
        } else if (await rules.take(value.byteLength)) {
          if (!over) controller.enqueue(value);
        } else cut('The preview reached its traffic limit.');
      } catch {
        cut('The connection to the preview broke.');
      }
    },
    async cancel() {
      finish();
      await reader.cancel().catch(() => {});
    },
  });
}
