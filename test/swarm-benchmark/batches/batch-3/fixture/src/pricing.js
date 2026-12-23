let discountPercent = 0;

/** Tells the price list about the family discount. The server does this when it starts. */
export function setFamilyDiscount(percent) {
  discountPercent = percent;
}

/** What one date of the lesson costs in cents, after the family discount. */
export function lessonPrice(school, lesson) {
  const { family } = school.students.get(lesson.student);
  const isFirst = school.families.get(family).students[0].id === lesson.student;
  return isFirst ? lesson.priceCents : (lesson.priceCents * (100 - discountPercent)) / 100;
}

export function euro(cents) {
  return `€${(cents / 100).toFixed(2)}`;
}
