Lending desk
============

The service behind the counter of a small town library: items, loans, holds, late fees and
overdue notices. Plain JavaScript on Node, no dependencies.

  npm test         run the tests
  npm run check    syntax of every file, and no skipped or focused tests
  npm start        serve on http://localhost:8080, state in lending-desk.json

How it fits together
--------------------

src/app.js      routes; createApp({ store, clock, policy }) returns { handle }
src/store.js    createStore(backend); a backend has async load() and save(state)
src/loans.js    checking out and giving back
src/holds.js    the waiting list
src/schedule.js opening days
src/fees.js     late fees
src/notices.js  texts of overdue notices
src/page.js     the member page
src/csv.js      export and import
src/policy.js   everything the library may decide: opening days, periods, fees

The counter software calls handle({ method, url, body }) and reads { status, type, body }, so
those shapes, createApp, createStore and memoryBackend must keep working. Its state is one JSON
document. Libraries update without a migration: a document written by an older version has to
keep working, also when a newer version adds a field.

Days are written YYYY-MM-DD, instants are ISO strings, money is whole cents.
