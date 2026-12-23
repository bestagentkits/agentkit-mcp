import { comingLessons } from './calendar.js';
import { showInvoice } from './invoices.js';
import { euro } from './pricing.js';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text as it was typed, also inside of an attribute. */
export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => ENTITIES[character]);
}

function layout(school, title, content) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - ${escapeHtml(school.settings.name)}</title>
</head>
<body>
<main>
${content}
</main>
</body>
</html>
`;
}

function lessonEntry(school, lesson) {
  const student = school.students.get(lesson.student).name;
  const state = lesson.cancelled ? ' (cancelled)' : '';
  return `<li>${lesson.date}, ${lesson.time}: ${escapeHtml(student)}, ${escapeHtml(lesson.instrument)}${state}</li>`;
}

/** The next four weeks of a family and the invoices that are not paid. */
export function familyPage(school, familyId) {
  const family = school.find('family', familyId);
  const lessons = comingLessons(school, familyId, 28).map((lesson) => lessonEntry(school, lesson));
  const open = [...school.invoices.values()]
    .filter((invoice) => invoice.family === familyId)
    .map(({ number }) => showInvoice(school, number))
    .filter(({ openCents }) => openCents > 0)
    .map(({ number, month, openCents }) => `<li>Invoice ${number} for ${month}: ${euro(openCents)}</li>`);
  return layout(
    school,
    family.name,
    `<h1>${escapeHtml(family.name)}</h1>
<h2>Coming lessons</h2>
${lessons.length > 0 ? `<ul>\n${lessons.join('\n')}\n</ul>` : '<p>None in the next four weeks.</p>'}
<h2>To be paid</h2>
${open.length > 0 ? `<ul>\n${open.join('\n')}\n</ul>` : '<p>Nothing.</p>'}`,
  );
}
