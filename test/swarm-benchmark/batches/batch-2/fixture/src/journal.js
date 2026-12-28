import { open, readFile } from 'node:fs/promises';

const NEWLINE = 0x0a;

async function load(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return Buffer.alloc(0);
    throw error;
  }
}

/** The length of the whole lines at the start of `bytes`. */
const wholeLines = (bytes) => bytes.lastIndexOf(NEWLINE) + 1;

/**
 * The journal in the file at `path`: one event as JSON on each line. A file that does not exist is
 * an empty journal, and the first append creates it.
 */
export function openJournal(path) {
  let last = Promise.resolve();

  async function write(lines) {
    const bytes = await load(path);
    const file = await open(path, bytes.length === 0 ? 'w' : 'r+');
    try {
      const end = wholeLines(bytes);
      await file.truncate(end);
      await file.write(lines, end);
      await file.sync();
    } finally {
      await file.close();
    }
  }

  return {
    /**
     * All events, the oldest first. A last line without its line break was cut off by a power
     * failure and is left out. Any other line that is not JSON is an error that names the line.
     */
    async read() {
      const bytes = await load(path);
      const lines = bytes.toString('utf8', 0, wholeLines(bytes)).split('\n').slice(0, -1);
      return lines.map((line, index) => {
        try {
          return JSON.parse(line);
        } catch {
          throw new Error(`${path}, line ${index + 1} is damaged`);
        }
      });
    },

    /**
     * Adds events at the end, in place of a line that was cut off. An event without a type is a
     * TypeError, and then none of `events` is written. Appends that are started at the same time are
     * written in the order in which they were started, and one that fails does not stop the next.
     */
    async append(events) {
      if (events.some((event) => typeof event?.type !== 'string')) throw new TypeError('an event needs a type');
      const lines = events.map((event) => `${JSON.stringify(event)}\n`).join('');
      const mine = last.then(() => write(lines));
      last = mine.catch(() => {});
      return mine;
    },
  };
}
