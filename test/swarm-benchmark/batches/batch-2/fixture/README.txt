Round book
==========

Plans the rounds of a small courier: which van takes which parcel, in which order and at what
time, and what became of each parcel. Plain JavaScript on Node, no dependencies.

  npm test         run the tests
  npm run check    syntax of every file, and no skipped or focused tests

  node bin/rounds.js book < bookings.txt      enter a list of parcels
  node bin/rounds.js plan 2026-03-02          plan the rounds of a day
  node bin/rounds.js show 2026-03-02          the rounds, and what became of each parcel
  node bin/rounds.js sheet 2026-03-02 blue    the sheet for a driver, as a web page
  node bin/rounds.js scan < scans.txt         enter what the phones of the drivers recorded
  node bin/rounds.js status P12               everything about one parcel

A booking is one line with these fields, separated by semicolons. Phone and note may be empty.
A line that starts with # is a comment. When one line is wrong, nothing of the list is entered.

  name; address; latitude; longitude; phone; kilos; day; time window; note
  Ines Orr; 4 Mill Lane; 10.021; -30.013; 555 0101; 2.5; 2026-03-02; 09:00-11:30; ring twice

A scan is one line of JSON:

  {"type":"delivered","at":"2026-03-02T10:42:05","parcel":"P12","signedBy":"I. Orr"}
  {"type":"missed","at":"2026-03-02T10:42:05","parcel":"P12","reason":"nobody home"}

Where things are
----------------

bin/rounds.js      the command line around execute
src/commands.js    execute(args, { journal, input, settings, now }): every command
src/journal.js     the file with everything that happened, one event on each line
src/day-book.js    what the journal adds up to: parcels and plans
src/bookings.js    reads a list of bookings
src/planner.js     spreads the parcels over the vans
src/timetable.js   when a van is where
src/geo.js         distances and driving times
src/clock.js       times of the day
src/sheet.js       the sheet for a driver
src/settings.js    what a courier may decide: vans, depot, speed

The office software calls execute itself. It answers { ok: true, data, text } or
{ ok: false, error }, so execute, defaultSettings, openJournal and the present fields of data
must keep working. It also brings its own journal: an object with async read(), which gives all
events, and async append(events).

Nothing in the journal is ever changed or removed, and journals of older versions have to keep
working. An event of an unknown type is ignored.

A day is written 2026-03-02 and a moment 2026-03-02T10:42:05. Everything happens in one town, so
there are no time zones: every time is the one on the clock of the depot.
