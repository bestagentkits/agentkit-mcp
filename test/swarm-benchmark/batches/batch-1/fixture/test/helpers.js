import { createApp } from '../src/app.js';
import { createStore, emptyState, memoryBackend } from '../src/store.js';

/** A desk at noon on `day`, with two members and one single-copy book. */
export function openDesk(day = '2026-03-02', changes = {}) {
  let now = new Date(`${day}T17:00:00Z`);
  const backend = memoryBackend({
    ...emptyState(),
    nextId: 100,
    items: [{ id: 'I1', title: 'Emma', author: 'Jane Austen', kind: 'book', copies: 1 }],
    members: [
      { id: 'M1', name: 'Ada', email: 'ada@example.com' },
      { id: 'M2', name: 'Ben', email: 'ben@example.com' },
    ],
    ...changes,
  });
  const app = createApp({ store: createStore(backend), clock: () => now });
  return {
    state: () => backend.load(),
    moveTo: (next) => {
      now = new Date(`${next}T17:00:00Z`);
    },
    get: (url) => app.handle({ method: 'GET', url }),
    post: (url, body) => app.handle({ method: 'POST', url, body }),
  };
}
