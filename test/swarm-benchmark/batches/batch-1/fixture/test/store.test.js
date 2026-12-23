import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStore, emptyState, fileBackend } from '../src/store.js';

test('the state survives in a file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'desk-'));
  try {
    const store = createStore(fileBackend(join(dir, 'state.json')));
    assert.deepEqual(await store.read(), emptyState());
    await store.update((state) => {
      state.members.push({ id: 'M1', name: 'Ada', email: 'ada@example.com' });
    });
    assert.equal((await createStore(fileBackend(join(dir, 'state.json'))).read()).members[0].name, 'Ada');
  } finally {
    await rm(dir, { recursive: true });
  }
});
