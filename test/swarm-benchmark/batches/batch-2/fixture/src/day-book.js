import { RoundError } from './errors.js';

/** After this many visits without success a parcel goes back to the sender. */
const VISITS = 3;

/** What all events of a journal add up to. */
export class DayBook {
  #parcels = new Map();
  #plans = new Map();

  constructor(events) {
    for (const event of events) this.#add(event);
  }

  #add(event) {
    switch (event.type) {
      case 'booked':
        this.#parcels.set(event.parcel.id, { ...event.parcel, status: 'booked', visits: 0 });
        break;
      case 'planned':
        this.#plans.set(event.day, { day: event.day, rounds: event.rounds, left: event.left });
        break;
      case 'delivered': {
        const parcel = this.parcel(event.parcel);
        parcel.status = 'delivered';
        parcel.scannedAt = event.at;
        parcel.signedBy = event.signedBy;
        break;
      }
      case 'missed': {
        const parcel = this.parcel(event.parcel);
        parcel.visits += 1;
        parcel.status = parcel.visits < VISITS ? 'missed' : 'returned';
        parcel.scannedAt = event.at;
        parcel.reason = event.reason;
        break;
      }
    }
  }

  get nextNumber() {
    return this.#parcels.size + 1;
  }

  parcel(id) {
    const parcel = this.#parcels.get(id);
    if (!parcel) throw new RoundError(`There is no parcel ${id}.`);
    return parcel;
  }

  /** The latest plan of a day. */
  plan(day) {
    const plan = this.#plans.get(day);
    if (!plan) throw new RoundError(`There is no plan for ${day} yet.`);
    return plan;
  }

  /** What is still to be brought on `day`, with everything that is left from earlier days. */
  parcelsFor(day) {
    return [...this.#parcels.values()].filter(
      (parcel) => parcel.day <= day && (parcel.status === 'booked' || parcel.status === 'missed'),
    );
  }
}
