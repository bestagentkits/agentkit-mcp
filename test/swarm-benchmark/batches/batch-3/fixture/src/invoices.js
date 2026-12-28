import { datesOfMonth, lessonsOn } from './calendar.js';
import { lessonPrice } from './pricing.js';
import { Refusal } from './school.js';

let lastNumber = 0;

/** Goes on after the highest number that was used. The server does this when it starts. */
export function continueNumbers(school) {
  lastNumber = Math.max(0, ...school.invoices.keys());
}

const invoicesOf = (school, familyId) => [...school.invoices.values()].filter(({ family }) => family === familyId);

/** Lessons on an earlier invoice that were cancelled afterwards and that no invoice has credited yet. */
function creditsFor(school, familyId) {
  const earlier = invoicesOf(school, familyId);
  const credited = new Set(earlier.flatMap(({ credits }) => credits).map(({ lesson, date }) => `${lesson} ${date}`));
  return earlier
    .flatMap(({ lines }) => lines)
    .filter(({ lesson, date }) => school.cancellationOf(lesson, date)?.credited && !credited.has(`${lesson} ${date}`))
    .map(({ lesson, date, amountCents }) => ({ lesson, date, amountCents }));
}

function draftInvoice(school, family, month) {
  const lines = [];
  let totalCents = 0;
  for (const lesson of datesOfMonth(month).flatMap((date) => lessonsOn(school, date))) {
    const student = school.students.get(lesson.student);
    if (student.family !== family.id || school.cancellationOf(lesson.id, lesson.date)?.credited) continue;
    const price = lessonPrice(school, lesson);
    lines.push({
      lesson: lesson.id,
      date: lesson.date,
      text: `${student.name}, ${lesson.instrument}`,
      amountCents: Math.round(price),
    });
    totalCents += price;
  }

  const credits = creditsFor(school, family.id);
  for (const { amountCents } of credits) totalCents -= amountCents;

  return { family: family.id, month, lines, credits, totalCents: Math.max(0, Math.round(totalCents)) };
}

/** Issues the invoices of a month to all families that have none for it yet. */
export function issueInvoices(school, month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Refusal(400, 'The month has to be like 2026-09.');
  const issued = [];
  for (const family of school.families.values()) {
    if (invoicesOf(school, family.id).some((invoice) => invoice.month === month)) continue;
    const draft = draftInvoice(school, family, month);
    if (draft.lines.length === 0 && draft.credits.length === 0) continue;
    lastNumber += 1;
    school.record('invoice-issued', { number: lastNumber, ...draft });
    issued.push(showInvoice(school, lastNumber));
  }
  return issued;
}

/** An invoice with what was paid and what is still open. */
export function showInvoice(school, number) {
  const invoice = school.find('invoice', number);
  const paidCents = school.payments
    .filter((payment) => payment.invoice === invoice.number)
    .reduce((sum, { amountCents }) => sum + amountCents, 0);
  return { ...invoice, paidCents, openCents: invoice.totalCents - paidCents };
}

export function receivePayment(school, number, { amountCents }) {
  const invoice = school.find('invoice', number);
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new Refusal(400, 'The amount has to be in whole cents and more than 0.');
  }
  school.record('payment-received', { invoice: invoice.number, amountCents });
  return showInvoice(school, invoice.number);
}
