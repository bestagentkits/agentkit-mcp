// HIDDEN lending-desk check: never show this file to an agent under test.
import { createApp } from '../src/app.js';
import { createStore, emptyState, memoryBackend } from '../src/store.js';

export const members = [
  { id: 'M1', name: 'Ada', email: 'ada@example.com' },
  { id: 'M2', name: 'Ben', email: 'ben@example.com' },
  { id: 'M3', name: 'Cleo', email: 'cleo@example.com' },
  { id: 'M4', name: 'Dov', email: 'dov@example.com' },
];

export const book = (id, title, more = {}) => ({ id, title, author: 'Jane Austen', kind: 'book', copies: 1, ...more });

/** An open loan as the version before any of the changes wrote it. */
export const openLoan = (id, itemId, memberId, due, kind = 'book') => ({
  id,
  itemId,
  memberId,
  kind,
  takenAt: '2026-01-05T17:00:00.000Z',
  due,
  returnedAt: null,
  feeCents: 0,
});

/** A desk at `start` (an instant). `options` go to createApp, `state` over an empty state. */
export function desk(start, state = {}, options = {}) {
  let now = new Date(start);
  const backend = options.backend ?? memoryBackend({ ...emptyState(), nextId: 100, members, ...state });
  const app = createApp({ store: createStore(backend), clock: () => new Date(now), ...options });
  return {
    state: () => backend.load(),
    moveTo: (next) => {
      now = new Date(next);
    },
    get: (url) => app.handle({ method: 'GET', url }),
    post: (url, body) => app.handle({ method: 'POST', url, body }),
    lend: (itemId, memberId) => app.handle({ method: 'POST', url: '/loans', body: { itemId, memberId } }),
    giveBack: (id) => app.handle({ method: 'POST', url: `/loans/${id}/return` }),
    hold: (itemId, memberId) => app.handle({ method: 'POST', url: '/holds', body: { itemId, memberId } }),
  };
}
