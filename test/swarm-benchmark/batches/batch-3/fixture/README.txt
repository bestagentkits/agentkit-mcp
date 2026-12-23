Music school office
===================

Lessons, cancellations and invoices of a small music school. Plain JavaScript on Node, without
dependencies.

  npm start        serve on http://localhost:8090, the journal is school.jsonl
  npm test         run the tests
  npm run check    look for syntax errors and for tests that are switched off

The parts
---------

  src/server.js    createServer({ journal, settings, clock }) returns a http.Server
  src/routes.js    every address and what it does
  src/school.js    the School: what we know, built from the journal
  src/store.js     the journal, in a file or in memory
  src/calendar.js  days, holidays and which lessons take place when
  src/bookings.js  booking and cancelling
  src/pricing.js   what a lesson costs
  src/invoices.js  the monthly invoices
  src/pages.js     pages for the front desk
  src/settings.js  teachers, rooms, opening hours, holidays, discount

The journal
-----------

Nothing is ever changed or removed. Each thing that happens is one more entry in the journal, and
School.record() writes it and then applies it. Journals live longer than versions: entries that an
older version wrote have to keep working. Other programs use our addresses and createServer, so
what these answer today has to stay, unless a request says otherwise. More fields are fine.

Conventions
-----------

A date is YYYY-MM-DD and a month YYYY-MM. Which date it is right now is decided in one place only,
school.today(), by the clock on the wall of the school. A time is written the way people type it:
9:30 or 09:30 or 16:30. Money is in whole cents.

A lesson is weekly: it takes place each week on the weekday of "from", up to and including
"until", or without an end when "until" is null. A single lesson has the same "from" and "until".
There are no lessons in the holidays.
