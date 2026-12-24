/**
 * Every source that the web tools of a run really returned, kept by the runtime and not by a model. All
 * agents of a run share it, so a citation means the same page in each of their reports.
 */
export interface Source {
  /** `S1`, `S2`, … in the order in which the run first saw them. */
  id: string;
  url: string;
  title: string;
  /** When it was first returned, in ISO 8601. */
  foundAt: string;
  /** SHA-256 of the text that was returned for it last: the page, or only a search extract. */
  digest: string;
  /** False when only a search extract of it was ever seen. */
  isRead: boolean;
}
export interface FailedSource {
  url: string;
  reason: string;
}
export interface Register {
  sources: Source[];
  failed: FailedSource[];
  /** What kept searching from working, each once. */
  problems: string[];
}
export interface FoundSource {
  url: string;
  title: string;
  digest: string;
  isRead: boolean;
}
export interface Findings {
  found: readonly FoundSource[];
  failed?: FailedSource;
  problem?: string;
}

const MAX_SOURCES = 500;
const MAX_FAILED = 100;
const MAX_PROBLEMS = 10;
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|msclkid|mc_cid|mc_eid)$/i;

/** One form for the addresses that name the same page; null for what is no web address. */
export function normalizedUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  url.username = '';
  url.password = '';
  url.hash = '';
  url.hostname = url.hostname.replace(/\.+$/, '');
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  url.searchParams.sort();
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href.slice(0, 2_000);
}

interface Row extends Record<string, SqlStorageValue> {
  n: number;
  url: string;
  title: string;
  found_at: number;
  digest: string;
  is_read: number;
}

export class SourceRegister {
  private readonly storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
  }

  private sql(): SqlStorage {
    const { sql } = this.storage;
    sql.exec(`CREATE TABLE IF NOT EXISTS swarm_source (n INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL, found_at INTEGER NOT NULL, digest TEXT NOT NULL, is_read INTEGER NOT NULL)`);
    sql.exec('CREATE TABLE IF NOT EXISTS swarm_source_failed (url TEXT PRIMARY KEY, reason TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS swarm_source_problem (reason TEXT PRIMARY KEY)');
    return sql;
  }

  /**
   * Note what a tool call returned. The ids of the found sources, in order; null for one that is no web
   * address or no longer fits.
   */
  note({ found, failed, problem }: Findings, now: number): (string | null)[] {
    this.sql();
    return this.storage.transactionSync(() => {
      if (failed) this.fail(failed);
      if (problem) this.problem(problem);
      return found.map((source) => this.add(source, now));
    });
  }

  private add(source: FoundSource, now: number): string | null {
    const sql = this.sql();
    const url = normalizedUrl(source.url);
    if (!url) return null;
    sql.exec('DELETE FROM swarm_source_failed WHERE url = ?', url);
    const [known] = sql
      .exec<{ n: number; is_read: number }>('SELECT n, is_read FROM swarm_source WHERE url = ?', url)
      .toArray();
    const title = source.title.slice(0, 300);
    if (known) {
      // A search extract never replaces a page that was read.
      if (source.isRead || !known.is_read) {
        sql.exec(
          `UPDATE swarm_source SET digest = ?, is_read = ?, title = CASE WHEN ? = '' THEN title ELSE ? END
           WHERE n = ?`,
          source.digest,
          source.isRead ? 1 : 0,
          title,
          title,
          known.n,
        );
      }
      return `S${known.n}`;
    }
    const { count } = sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM swarm_source').one();
    if (count >= MAX_SOURCES) return null;
    const isRead = source.isRead ? 1 : 0;
    sql.exec('INSERT INTO swarm_source VALUES (?, ?, ?, ?, ?, ?)', count + 1, url, title, now, source.digest, isRead);
    return `S${count + 1}`;
  }

  /** A source that could not be read. One that was read before stays a source. */
  private fail({ url, reason }: FailedSource): void {
    const sql = this.sql();
    // What is no web address still goes into the result files: one line, without a password.
    const address =
      normalizedUrl(url) ??
      url
        .replace(/\/\/[^/\s]*@/, '//')
        .replace(/[\s<>]+/g, ' ')
        .slice(0, 500);
    if (sql.exec('SELECT 1 FROM swarm_source WHERE url = ? AND is_read = 1', address).toArray().length) return;
    const { count } = sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM swarm_source_failed').one();
    if (count < MAX_FAILED) sql.exec('INSERT OR REPLACE INTO swarm_source_failed VALUES (?, ?)', address, reason);
  }

  private problem(reason: string): void {
    const sql = this.sql();
    const { count } = sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM swarm_source_problem').one();
    if (count < MAX_PROBLEMS) sql.exec('INSERT OR IGNORE INTO swarm_source_problem VALUES (?)', reason);
  }

  list(): Register {
    const sql = this.sql();
    const sources = sql
      .exec<Row>('SELECT * FROM swarm_source ORDER BY n')
      .toArray()
      .map(({ n, url, title, found_at, digest, is_read }) => {
        const foundAt = new Date(found_at).toISOString();
        return { id: `S${n}`, url, title, foundAt, digest, isRead: is_read === 1 };
      });
    const failed = sql
      .exec<{ url: string; reason: string }>('SELECT * FROM swarm_source_failed ORDER BY url')
      .toArray();
    const problems = sql
      .exec<{ reason: string }>('SELECT reason FROM swarm_source_problem ORDER BY rowid')
      .toArray()
      .map(({ reason }) => reason);
    return { sources, failed, problems };
  }

  clear(): void {
    const sql = this.sql();
    for (const table of ['swarm_source', 'swarm_source_failed', 'swarm_source_problem'])
      sql.exec(`DELETE FROM ${table}`);
  }
}
