import type { SqlDatabase, SqlStatement, SqlValue } from '../../src/store/sql.js';

/**
 * The table references in `sql` whose owner is not bound: every aliased reference needs
 * `alias.owner = ?` or a join `alias.owner = other.owner` to a bound alias; every unaliased one
 * needs its own `owner = ?` (an INSERT target, its `owner` first column). An empty list means every
 * reference is scoped, whatever joins or subqueries the statement holds.
 */
export function unscopedReferences(sql: string): string[] {
  const missing: string[] = [];
  const insert = /INSERT(?: OR IGNORE)? INTO (subscription_[a-z_]+) \((\w+)/.exec(sql);
  if (insert && insert[2] !== 'owner') missing.push(`INSERT ${insert[1]}`);
  const body = insert ? sql.replace(insert[0], '') : sql;
  const aliases: string[] = [];
  let unaliased = 0;
  for (const match of body.matchAll(/\b(subscription_[a-z_]+)\b(?:\s+(?:AS\s+)?([a-z]{1,2})\b)?/g)) {
    if (match[2]) aliases.push(match[2]);
    else unaliased += 1;
  }
  const bound = new Set(aliases.filter((alias) => new RegExp(`\\b${alias}\\.owner = \\?`).test(body)));
  for (let changed = true; changed; ) {
    changed = false;
    for (const [, left, right] of body.matchAll(/\b([a-z]{1,2})\.owner = ([a-z]{1,2})\.owner\b/g)) {
      if (!left || !right) continue;
      const add = bound.has(left) ? right : bound.has(right) ? left : null;
      if (add && !bound.has(add)) {
        bound.add(add);
        changed = true;
      }
    }
  }
  for (const alias of aliases)
    if (!bound.has(alias)) missing.push(`${body.match(new RegExp(`subscription_[a-z_]+ (?:AS )?${alias}\\b`))?.[0]}`);
  const plain = body.match(/(?<![.\w])owner = \?/g)?.length ?? 0;
  if (plain < unaliased) missing.push(`${unaliased} unaliased references, ${plain} bound to an owner`);
  return missing;
}

/**
 * A database with D1's binding and batch contract over `node:sqlite`: every batched statement
 * answers `{ success, results, meta: { changes } }` (rows only for a statement that returns them),
 * a statement refuses more than 100 bound values, and binding a non-finite number fails, as D1 does.
 * The repository has no Workers runtime harness (no Miniflare or workerd in its dependencies), so
 * this exercises the result shapes and limits the store depends on.
 */
export function d1Shaped(inner: SqlDatabase, seen: { maxBound: number }): SqlDatabase {
  class D1Statement implements SqlStatement {
    constructor(readonly real: SqlStatement) {}
    bind(...values: SqlValue[]): SqlStatement {
      if (values.length > 100) throw new Error('D1_ERROR: too many SQL variables');
      if (values.some((value) => typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error('D1_TYPE_ERROR: unsupported value');
      }
      seen.maxBound = Math.max(seen.maxBound, values.length);
      return new D1Statement(this.real.bind(...values));
    }
    first<T>() {
      return this.real.first<T>();
    }
    all<T>() {
      return this.real.all<T>();
    }
    run() {
      return this.real.run();
    }
  }
  return {
    prepare: (sql) => new D1Statement(inner.prepare(sql)),
    async batch(list) {
      const results = await inner.batch(list.map((statement) => (statement as D1Statement).real));
      return results.map((result) => {
        const { results: rows, changes } = result as { results?: unknown[]; changes?: number | bigint };
        return { success: true, results: rows ?? [], meta: { changes: Number(changes ?? 0), duration: 0 } };
      });
    },
  };
}
