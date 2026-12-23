let holidays = [];

/** Tells the calendar when there are no lessons. The server does this when it starts. */
export function setHolidays(periods) {
  holidays = periods;
}

export function isHoliday(date) {
  return holidays.some(({ from, to }) => from <= date && date <= to);
}

/** Whether this is the YYYY-MM-DD of a day that exists. */
export function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

export function addDays(date, count) {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + count);
  return day.toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000;
}

export function datesOfMonth(month) {
  const dates = [];
  for (let date = `${month}-01`; date.startsWith(month); date = addDays(date, 1)) dates.push(date);
  return dates;
}

/** Minutes since midnight of a time like 9:30, or NaN. */
export function toMinutes(time) {
  const [, hours, minutes] = /^(\d{1,2}):([0-5]\d)$/.exec(time) ?? [];
  return Number(hours) * 60 + Number(minutes);
}

function takesPlaceOn({ from, until }, date) {
  return from <= date && (until === null || date <= until) && daysBetween(from, date) % 7 === 0;
}

/** The lessons of one day in the order of the day, with `cancelled` for each of them. */
export function lessonsOn(school, date) {
  if (isHoliday(date)) return [];
  return [...school.lessons.values()]
    .filter((lesson) => takesPlaceOn(lesson, date))
    .map((lesson) => ({ ...lesson, date, cancelled: Boolean(school.cancellationOf(lesson.id, date)) }))
    .sort((a, b) => (a.time < b.time ? -1 : 1));
}

/** What a family has in the next `days` days, today included. */
export function comingLessons(school, familyId, days) {
  const today = school.today();
  return Array.from({ length: days }, (_, index) => lessonsOn(school, addDays(today, index)))
    .flat()
    .filter((lesson) => school.students.get(lesson.student).family === familyId);
}
