// The runner kills this one-shot process on cancellation. A blocked sqlite3_step
// cannot prevent the HTTP server or its deadline timer from running.
import { DatabaseSync } from 'node:sqlite';

process.once('message', ({ path, schema, values = [] }) => {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false, enableDoubleQuotedStringLiterals: false });
  db.exec(
    'PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA hard_heap_limit=33554432; BEGIN',
  );
  process.send(db.prepare(schema).all(...values));
  process.once('message', ({ select, values, maxBytes }) => {
    const rows = [];
    let bytes = 0;
    for (const row of db.prepare(select).iterate(...values)) {
      rows.push(row);
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > maxBytes) break;
    }
    db.close();
    process.send(rows, () => process.disconnect());
  });
});
