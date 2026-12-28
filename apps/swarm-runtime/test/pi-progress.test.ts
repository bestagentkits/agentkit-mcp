import type { ConversationWatch } from '@earendil-works/pi-durable';
import { describe, expect, it, vi } from 'vitest';
import { observePi } from '../src/pi-progress.js';

const view = (taskId: number) => ({
  entries: ['private transcript'],
  docs: { 'pi.live': { run: { taskId }, generation: { message: 'private text' }, tools: [{ name: 'private alias' }] } },
});

describe('observing Pi progress', () => {
  it('folds repeated updates, ignores transient errors and rejoins once from the current value', async () => {
    const signal = new AbortController();
    const note = vi.fn(async (_id: number) => {});
    const stop = vi.fn(async () => ({ kind: 'stopped' }));
    let joins = 0;
    const open = async () => {
      joins++;
      const next = joins + 1;
      let end = () => {};
      const closed = new Promise((resolve) => {
        end = () => resolve({ kind: 'failed', error: 'private' });
      });
      return {
        value: view(joins),
        start(listener: (call: unknown) => Promise<void>) {
          void (async () => {
            await listener({ kind: 'failed', error: 'private' });
            await listener({ kind: 'value', value: view(next - 1) });
            await listener({ kind: 'value', value: view(next) });
            end();
          })();
        },
        closed,
        stop,
      } as unknown as ConversationWatch;
    };
    await observePi(open, signal.signal, note);
    expect(joins).toBe(2);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(note.mock.calls).toEqual([[1], [2], [3]]);
  });

  it('detaches an active listener and ignores a late delivery after cancellation', async () => {
    const signal = new AbortController();
    const note = vi.fn(async (_id: number) => {});
    let end = () => {};
    const closed = new Promise((resolve) => {
      end = () => resolve({ kind: 'stopped' });
    });
    const stop = vi.fn(async () => end());
    const watch = {
      value: view(1),
      start(listener: (call: unknown) => Promise<void>) {
        signal.abort();
        void listener({ kind: 'value', value: view(2) });
      },
      closed,
      stop,
    } as unknown as ConversationWatch;
    await observePi(async () => watch, signal.signal, note);
    expect(note.mock.calls).toEqual([[1]]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('stops a watch acquired after cancellation without publishing its snapshot', async () => {
    const signal = new AbortController();
    const stop = vi.fn(async () => ({ kind: 'stopped' }));
    const note = vi.fn();
    const done = observePi(async () => ({ value: view(1), stop }) as unknown as ConversationWatch, signal.signal, note);
    signal.abort();
    await done;
    expect(stop).toHaveBeenCalledOnce();
    expect(note).not.toHaveBeenCalled();
  });

  it('leaves wait in control if the session cannot supply a watch', async () => {
    const open = vi.fn(async () => {
      throw new Error('private');
    });
    const note = vi.fn();
    await observePi(open, new AbortController().signal, note);
    expect(open).toHaveBeenCalledTimes(2);
    expect(note).not.toHaveBeenCalled();
  });
});
