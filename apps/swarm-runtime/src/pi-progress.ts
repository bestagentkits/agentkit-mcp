import type { ConversationView, ConversationWatch, LiveState } from '@earendil-works/pi-durable';

/**
 * A watch is a hint. Pi folds revisions while a listener is busy and may omit a whole generation.
 * Read only the live task number, never forward an entry, a partial response, a tool slot or an error.
 * A transient failed call recovers in place. Reacquire a closed watch once, then leave progress to wait.
 */
export async function observePi(
  open: () => Promise<ConversationWatch>,
  signal: AbortSignal,
  generating: (taskId: number) => Promise<void>,
): Promise<void> {
  let last = -1;
  const accept = async (view: ConversationView) => {
    if (signal.aborted) return;
    const live = view.docs['pi.live'] as LiveState | undefined;
    const id = live?.run?.taskId;
    if (!live?.generation || id === undefined || !Number.isSafeInteger(id) || id <= last) return;
    last = id;
    await generating(id);
  };
  for (let tries = 0; tries < 2 && !signal.aborted; tries++) {
    try {
      const watch = await open();
      let stopping: Promise<unknown> | undefined;
      const stop = () => {
        stopping ??= watch.stop().catch(() => {});
      };
      signal.addEventListener('abort', stop, { once: true });
      try {
        await accept(watch.value);
        if (signal.aborted) return;
        watch.start(async (call) => {
          if (call.kind === 'value') await accept(call.value);
        });
        const end = await watch.closed;
        if (end.kind !== 'failed' && end.kind !== 'ended') return;
      } finally {
        signal.removeEventListener('abort', stop);
        stop();
        await stopping;
      }
    } catch {
      // Older sessions and unavailable watches are harmless. Do not expose a diagnostic from Pi.
    }
  }
}
