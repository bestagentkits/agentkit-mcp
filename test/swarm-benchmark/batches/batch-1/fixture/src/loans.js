import { findItem, findMember } from './catalog.js';
import { dayOf } from './dates.js';
import { LibraryError } from './errors.js';
import { lateFee } from './fees.js';
import { freeCopies, setCopiesAside } from './holds.js';
import { dueDay } from './schedule.js';

export function findLoan(state, id) {
  const loan = state.loans.find((candidate) => candidate.id === id);
  if (!loan) throw new LibraryError(404, 'unknown_loan', `There is no loan ${id}.`);
  return loan;
}

export function checkOut(state, { itemId, memberId }, now, policy) {
  const item = findItem(state, itemId);
  const member = findMember(state, memberId);
  const ready = state.holds.find(
    (hold) => hold.itemId === item.id && hold.memberId === member.id && hold.status === 'ready',
  );
  if (!ready && freeCopies(state, item) <= 0) {
    throw new LibraryError(409, 'no_copy', `Every copy of "${item.title}" is lent or set aside.`);
  }
  if (ready) ready.status = 'collected';
  const loan = {
    id: `L${state.nextId}`,
    itemId: item.id,
    memberId: member.id,
    kind: item.kind,
    takenAt: now,
    due: dueDay(dayOf(now), policy),
    returnedAt: null,
    feeCents: 0,
  };
  state.nextId += 1;
  state.loans.push(loan);
  return loan;
}

export function giveBack(state, loanId, now, policy) {
  const loan = findLoan(state, loanId);
  if (loan.returnedAt) throw new LibraryError(409, 'already_returned', `Loan ${loan.id} was given back before.`);
  loan.returnedAt = now;
  loan.feeCents = lateFee(loan, now, policy);
  setCopiesAside(state, findItem(state, loan.itemId), now, policy);
  return loan;
}
