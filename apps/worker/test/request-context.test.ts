import { describe, expect, it, vi } from 'vitest';
import { keepAliveInRequest, withRequestContext } from '../src/request-context.js';

const context = () => ({ waitUntil: vi.fn() });

describe('request context', () => {
  it('hands work to the request that started it, even after a later request began and ended', async () => {
    const first = context();
    const second = context();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const work = Promise.resolve('delivered');
    // The first request commits only after awaiting, while the second runs start to finish.
    const committing = withRequestContext(first, async () => {
      await gate;
      keepAliveInRequest(work);
    });
    await withRequestContext(second, async () => {
      await Promise.resolve();
    });
    release();
    await committing;
    expect(first.waitUntil).toHaveBeenCalledExactlyOnceWith(work);
    expect(second.waitUntil).not.toHaveBeenCalled();
  });

  it('keeps nothing alive outside a request or for a request without an execution context', () => {
    const work = Promise.resolve();
    expect(() => keepAliveInRequest(work)).not.toThrow();
    expect(withRequestContext(undefined, () => 'served')).toBe('served');
  });
});
