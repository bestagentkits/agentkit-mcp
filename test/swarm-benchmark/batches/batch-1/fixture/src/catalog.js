import { LibraryError } from './errors.js';

export function findItem(state, id) {
  const item = state.items.find((candidate) => candidate.id === id);
  if (!item) throw new LibraryError(404, 'unknown_item', `There is no item ${id}.`);
  return item;
}

export function findMember(state, id) {
  const member = state.members.find((candidate) => candidate.id === id);
  if (!member) throw new LibraryError(404, 'unknown_member', `There is no member ${id}.`);
  return member;
}

export function addItem(state, { title, author, kind = 'book', copies = 1 }, policy) {
  if (!title) throw new LibraryError(400, 'invalid_item', 'An item needs a title.');
  if (!policy.fees[kind]) throw new LibraryError(400, 'invalid_item', `Unknown kind ${kind}.`);
  if (!Number.isInteger(copies) || copies < 1) {
    throw new LibraryError(400, 'invalid_item', 'An item needs at least one copy.');
  }
  const item = { id: `I${state.nextId}`, title, author: author ?? '', kind, copies };
  state.nextId += 1;
  state.items.push(item);
  return item;
}
