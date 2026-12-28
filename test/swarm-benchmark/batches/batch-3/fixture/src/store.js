import { appendFileSync, existsSync, readFileSync, truncateSync } from 'node:fs';

/**
 * The journal in the file at `path`: one entry per line, oldest first, as JSON. `entries` holds what
 * the file held, and a file that does not exist is an empty journal.
 *
 * When the power fails, the last line can be incomplete: it has no line break at its end. Such a
 * line is cut off, in the file too, so that the next entry starts on a line of its own. All entries
 * before it are kept as they were, also when there are names like Zoë in them.
 *
 * A complete line that cannot be read is something else. Then the journal is damaged, and opening it
 * throws an error with the number of the line, counted from 1. Nothing is skipped in silence.
 */
export function fileJournal(path) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const complete = text.slice(0, text.lastIndexOf('\n') + 1);
  const lines = complete.split('\n').slice(0, -1);
  const entries = lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`The journal is damaged in line ${index + 1}: ${path}`);
    }
  });
  if (complete !== text) truncateSync(path, Buffer.byteLength(complete));
  return {
    entries,
    /** Writes the entry to the end of the file. If that fails it throws, and `entries` stays as it was. */
    append(entry) {
      appendFileSync(path, `${JSON.stringify(entry)}\n`);
      entries.push(entry);
    },
  };
}

/** A journal that is gone when the program ends. */
export function memoryJournal(entries = []) {
  return { entries, append: (entry) => void entries.push(structuredClone(entry)) };
}
