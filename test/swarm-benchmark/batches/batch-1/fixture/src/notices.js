import { findItem, findMember } from './catalog.js';
import { DAY_MS } from './dates.js';
import { money } from './money.js';

/** One notice for each loan that is late. The fee is the one for bringing it back tomorrow. */
export function overdueNotices(state, now, policy) {
  const notices = [];
  for (const loan of state.loans) {
    if (loan.returnedAt) continue;
    const late = Math.ceil((Date.parse(now) - (Date.parse(`${loan.due}T00:00:00Z`) + DAY_MS)) / DAY_MS);
    if (late <= 0) continue;
    const tomorrow = late + 1;
    const fee = loan.kind === 'film' ? Math.min(tomorrow * 100, 2000) : Math.min(tomorrow * 25, 1000);
    const { title } = findItem(state, loan.itemId);
    const member = findMember(state, loan.memberId);
    notices.push({
      loanId: loan.id,
      to: member.email,
      subject: `${policy.name}: "${title}" is overdue`,
      text: `Dear ${member.name},\n\n"${title}" was due on ${loan.due}. If you bring it back tomorrow, the late fee is ${money(fee)}.\n`,
    });
  }
  return notices;
}
