import { bookLesson, cancelLesson } from './bookings.js';
import { isDate, lessonsOn } from './calendar.js';
import { issueInvoices, receivePayment, showInvoice } from './invoices.js';
import { familyPage } from './pages.js';
import { Refusal } from './school.js';

const ok = (json) => ({ status: 200, json });
const created = (json) => ({ status: 201, json });

function addFamily({ school, body: { name, email, students } }) {
  if (!name || !email) throw new Refusal(400, 'A family needs a name and an email address.');
  if (!Array.isArray(students) || students.length === 0 || !students.every(Boolean)) {
    throw new Refusal(400, 'A family needs the name of at least one student.');
  }
  const id = `F${school.families.size + 1}`;
  const firstNumber = school.students.size + 1;
  school.record('family-joined', {
    id,
    name,
    email,
    students: students.map((student, index) => ({ id: `S${firstNumber + index}`, name: student })),
  });
  return created(school.find('family', id));
}

function showDay({ school, params: { date } }) {
  if (!isDate(date)) throw new Refusal(400, 'The day has to be a date like 2026-09-07.');
  const lessons = lessonsOn(school, date).map(({ id, time, minutes, student, teacher, room, instrument, cancelled }) => ({
    id,
    time,
    minutes,
    student: school.find('student', student).name,
    teacher: school.find('teacher', teacher).name,
    room: school.find('room', room).name,
    instrument,
    cancelled,
  }));
  return ok({ date, lessons });
}

function listInvoices({ school, query }) {
  const month = query.get('month');
  const invoices = [...school.invoices.values()].filter((invoice) => !month || invoice.month === month);
  return ok({ invoices: invoices.map(({ number }) => showInvoice(school, number)) });
}

/** `:name` stands for a part of the address and arrives in `params`. */
export const routes = {
  'POST /families': addFamily,
  'GET /families/:id': ({ school, params }) => ({ status: 200, html: familyPage(school, params.id) }),

  'GET /days/:date': showDay,

  'POST /lessons': ({ school, body }) => created(bookLesson(school, body)),
  'POST /lessons/:id/cancellations': ({ school, params, body }) => created(cancelLesson(school, params.id, body)),

  'GET /invoices': listInvoices,
  'POST /invoices': ({ school, body }) => created({ invoices: issueInvoices(school, body.month) }),
  'GET /invoices/:number': ({ school, params }) => ok(showInvoice(school, params.number)),
  'POST /invoices/:number/payments': ({ school, params, body }) => created(receivePayment(school, params.number, body)),
};
