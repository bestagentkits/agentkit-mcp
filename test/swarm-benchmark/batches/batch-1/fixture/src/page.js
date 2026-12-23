import { findItem } from './catalog.js';
import { DAY_MS } from './dates.js';
import { money } from './money.js';

function feeToday(loan, now) {
  const late = Math.ceil((Date.parse(now) - Date.parse(`${loan.due}T00:00:00Z`)) / DAY_MS) - 1;
  if (late <= 0) return 0;
  if (loan.kind === 'film') return Math.min(late * 100, 2000);
  return Math.min(late * 25, 1000);
}

/** What the desk sees about a member: the open loans and what each would cost today. */
export function memberPage(state, member, now, policy) {
  const loans = state.loans.filter((loan) => loan.memberId === member.id && !loan.returnedAt);
  const lines = loans.map((loan) => {
    const { title } = findItem(state, loan.itemId);
    return `<li>${title}, due ${loan.due}, fee ${money(feeToday(loan, now))}</li>`;
  });
  return `<!doctype html>
<title>${policy.name}</title>
<h1>${member.name}</h1>
<ul>${lines.join('')}</ul>
`;
}
