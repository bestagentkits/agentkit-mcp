/** A request that we turn down. The text is shown to the person who asked. */
export class Refusal extends Error {
  constructor(status, text) {
    super(text);
    this.status = status;
  }
}

export class School {
  families = new Map();
  students = new Map();
  lessons = new Map();
  /** By lesson and date, see cancellationOf(). */
  cancellations = new Map();
  /** By number. */
  invoices = new Map();
  payments = [];

  #journal;
  #clock;

  constructor({ journal, settings, clock }) {
    this.settings = settings;
    this.#journal = journal;
    this.#clock = clock;
    for (const entry of journal.entries) this.#apply(entry);
  }

  now() {
    return this.#clock();
  }

  today() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.settings.timeZone }).format(this.now());
  }

  /** The only way to change something. */
  record(type, data) {
    const entry = { type, at: this.now().toISOString(), ...data };
    this.#journal.append(entry);
    this.#apply(entry);
  }

  #apply({ type, at, ...data }) {
    switch (type) {
      case 'family-joined':
        this.families.set(data.id, data);
        for (const student of data.students) this.students.set(student.id, { ...student, family: data.id });
        break;
      case 'lesson-booked':
        this.lessons.set(data.id, data);
        break;
      case 'lesson-cancelled':
        this.cancellations.set(`${data.lesson} ${data.date}`, { ...data, at });
        break;
      case 'invoice-issued':
        this.invoices.set(data.number, { ...data, issuedAt: at });
        break;
      case 'payment-received':
        this.payments.push({ ...data, at });
        break;
      default:
        throw new Error(`The journal has an entry of the unknown type ${type}`);
    }
  }

  cancellationOf(lessonId, date) {
    return this.cancellations.get(`${lessonId} ${date}`);
  }

  /** Finds something by its id, or refuses. `kind` is the word for it in the message. */
  find(kind, id) {
    const { teachers, rooms } = this.settings;
    const found = {
      family: () => this.families.get(id),
      student: () => this.students.get(id),
      lesson: () => this.lessons.get(id),
      invoice: () => this.invoices.get(Number(id)),
      teacher: () => teachers.find((teacher) => teacher.id === id),
      room: () => rooms.find((room) => room.id === id),
    }[kind]();
    if (!found) throw new Refusal(404, `We have no ${kind} ${id}.`);
    return found;
  }
}
