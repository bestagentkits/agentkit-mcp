import { daysBetween, isDate, lessonsOn, toMinutes } from './calendar.js';
import { Refusal } from './school.js';

function overlap(a, b) {
  const startA = toMinutes(a.time);
  const startB = toMinutes(b.time);
  return startA < startB + b.minutes && startB < startA + a.minutes;
}

/** A lesson that already has the room or the teacher that the new lesson needs. */
function findClash(school, lesson) {
  return lessonsOn(school, lesson.from).find(
    (other) =>
      !other.cancelled && (other.room === lesson.room || other.teacher === lesson.teacher) && overlap(other, lesson),
  );
}

export function bookLesson(school, { student, teacher, room, instrument, from, until, time, minutes, priceCents }) {
  school.find('student', student);
  school.find('teacher', teacher);
  school.find('room', room);
  if (!instrument) throw new Refusal(400, 'Which instrument is it?');
  if (!isDate(from)) throw new Refusal(400, 'The first day has to be a date like 2026-09-07.');
  if (until != null && !(isDate(until) && until >= from)) {
    throw new Refusal(400, 'The last day has to be a date that is not before the first day.');
  }
  if (!Number.isInteger(minutes) || minutes <= 0) throw new Refusal(400, 'How many minutes does it take?');
  if (!Number.isInteger(priceCents) || priceCents < 0) throw new Refusal(400, 'The price has to be in whole cents.');
  const start = toMinutes(time);
  const { opens, closes } = school.settings;
  if (!(start >= toMinutes(opens) && start + minutes <= toMinutes(closes))) {
    throw new Refusal(400, `We are open from ${opens} to ${closes}.`);
  }

  const lesson = { student, teacher, room, instrument, from, until: until ?? null, time, minutes, priceCents };
  const clash = findClash(school, lesson);
  if (clash) {
    const taken = clash.room === room ? 'The room' : 'The teacher';
    throw new Refusal(409, `${taken} is taken at ${clash.time} by lesson ${clash.id}.`);
  }
  const id = `L${school.lessons.size + 1}`;
  school.record('lesson-booked', { id, ...lesson });
  return school.find('lesson', id);
}

/** Whether a family that cancels today gets a credit for the lesson on `date`. */
export function isInTime(school, date) {
  return daysBetween(school.today(), date) >= school.settings.cancelDaysAhead;
}

/** Cancels one date of a lesson. It is always credited when the school is the one that cancels. */
export function cancelLesson(school, lessonId, { date, by }) {
  school.find('lesson', lessonId);
  if (by !== 'family' && by !== 'school') throw new Refusal(400, 'Who cancels, the family or the school?');
  if (!isDate(date) || !lessonsOn(school, date).some(({ id }) => id === lessonId)) {
    throw new Refusal(400, `Lesson ${lessonId} does not take place on ${date}.`);
  }
  if (school.cancellationOf(lessonId, date)) throw new Refusal(409, `The lesson on ${date} is cancelled already.`);
  school.record('lesson-cancelled', { lesson: lessonId, date, by, credited: by === 'school' || isInTime(school, date) });
  return school.cancellationOf(lessonId, date);
}
