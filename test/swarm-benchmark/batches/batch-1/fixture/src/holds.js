import { dayOf } from './dates.js';
import { LibraryError } from './errors.js';
import { addOpenDays } from './schedule.js';

/** Copies on the shelf that nobody has borrowed and that are not set aside for a member. */
export function freeCopies(state, item) {
  const lent = state.loans.filter((loan) => loan.itemId === item.id && !loan.returnedAt).length;
  const setAside = state.holds.filter((hold) => hold.itemId === item.id && hold.status === 'ready').length;
  return item.copies - lent - setAside;
}

/** Sets free copies aside for the members who have waited longest. */
export function setCopiesAside(state, item, now, policy) {
  for (const hold of state.holds) {
    if (hold.itemId !== item.id || hold.status !== 'waiting') continue;
    if (freeCopies(state, item) <= 0) return;
    hold.status = 'ready';
    hold.readyUntil = addOpenDays(dayOf(now), policy.pickupOpenDays, policy);
  }
}

export function placeHold(state, item, member, now) {
  if (freeCopies(state, item) > 0) {
    throw new LibraryError(409, 'copy_available', `A copy of "${item.title}" is on the shelf.`);
  }
  const open = (hold) => hold.status === 'waiting' || hold.status === 'ready';
  if (state.holds.some((hold) => hold.itemId === item.id && hold.memberId === member.id && open(hold))) {
    throw new LibraryError(409, 'already_waiting', `${member.name} is already on the list.`);
  }
  const hold = { id: `H${state.nextId}`, itemId: item.id, memberId: member.id, placedAt: now, status: 'waiting' };
  state.nextId += 1;
  state.holds.push(hold);
  return hold;
}
