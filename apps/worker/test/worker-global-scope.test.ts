import { afterEach, describe, expect, it, vi } from 'vitest';

describe('worker module load', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Workers rejects an upload whose global scope generates random values, sets a timer or starts
  // I/O ("Disallowed operation called within global scope"), so loading the entry must do none.
  it('generates no random values, sets no timers and starts no I/O in global scope', async () => {
    vi.resetModules();
    const calls = [
      vi.spyOn(crypto, 'randomUUID'),
      vi.spyOn(crypto, 'getRandomValues'),
      vi.spyOn(Math, 'random'),
      vi.spyOn(globalThis, 'setTimeout'),
      vi.spyOn(globalThis, 'setInterval'),
      vi.spyOn(globalThis, 'fetch'),
    ];
    const worker = await import('../src/index.js');
    expect(worker.default).toBeDefined();
    for (const spy of calls) expect(spy).not.toHaveBeenCalled();
  });
});
