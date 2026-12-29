import { describe, expect, it, vi } from 'vitest';
import { type Layer, layerStack } from '../src/app/dismiss.js';

const press = (target: string) => ({ target, x: 0, y: 0 });

function layer(holds: string[], busy = false): Layer & { dismiss: ReturnType<typeof vi.fn<() => void>> } {
  return { holds: (node) => holds.includes(node as string), busy: () => busy, dismiss: vi.fn<() => void>() };
}

describe('what a press leaves behind', () => {
  it('closes a layer only when the whole press missed it', () => {
    const stack = layerStack();
    const menu = layer(['menu', 'item']);
    stack.open(menu);
    expect(stack.outside([press('item')])).toEqual([]);
    // A selection dragged out of the layer, or into it, keeps it open.
    expect(stack.outside([press('page'), press('item'), press('page')])).toEqual([]);
    expect(stack.outside([press('page'), press('page'), press('page')])).toEqual([menu]);
  });

  it('counts a press on a layer above as a press on the ones under it', () => {
    const stack = layerStack();
    const question = layer(['question']);
    const palette = layer(['palette', 'backdrop']);
    stack.open(question);
    stack.open(palette);
    expect(stack.outside([press('palette')])).toEqual([]);
    expect(stack.outside([press('page')])).toEqual([question, palette]);
  });

  it('lets a dialog call its own backdrop outside, without closing what is under it', () => {
    const stack = layerStack();
    const sheet = layer(['sheet']);
    const dialog = { ...layer(['box', 'backdrop']), pressed: (at: { target: unknown }) => at.target === 'box' };
    stack.open(sheet);
    stack.open(dialog);
    expect(stack.outside([press('backdrop')])).toEqual([dialog]);
    expect(stack.outside([press('box')])).toEqual([]);
  });

  it('leaves a layer with a write in flight', () => {
    const stack = layerStack();
    stack.open(layer(['dialog'], true));
    expect(stack.outside([press('page')])).toEqual([]);
  });
});

describe('Escape', () => {
  it('reaches the newest layer only, and nothing when none is open', () => {
    const stack = layerStack();
    expect(stack.escape()).toBe(false);
    const under = layer([]);
    const top = layer([]);
    stack.open(under);
    const close = stack.open(top);
    expect(stack.escape()).toBe(true);
    expect(top.dismiss).toHaveBeenCalledTimes(1);
    expect(under.dismiss).not.toHaveBeenCalled();
    close();
    expect(stack.has(top)).toBe(false);
    stack.escape();
    expect(under.dismiss).toHaveBeenCalledTimes(1);
  });

  it('is taken, but closes nothing, while the top layer writes', () => {
    const stack = layerStack();
    const under = layer([]);
    const writing = layer([], true);
    stack.open(under);
    stack.open(writing);
    expect(stack.escape()).toBe(true);
    expect(writing.dismiss).not.toHaveBeenCalled();
    expect(under.dismiss).not.toHaveBeenCalled();
  });
});
