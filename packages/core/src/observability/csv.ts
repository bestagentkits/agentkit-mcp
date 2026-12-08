/**
 * Spreadsheet-safe CSV shared by every observability export (usage reports and diagnostics
 * exports). Values are expected to be sanitized already (scrubbed and neutralized by the views that
 * produce them); this adds the spreadsheet safety: a text cell that could start a formula (`=`, `+`,
 * `-`, `@`, tab or carriage return first) gets a leading apostrophe, and cells with a comma, quote or
 * line break are quoted with doubled quotes (RFC 4180). Lines end in CRLF.
 */

export type CsvCell = string | number | boolean | null;

/** One CSV cell; numbers and booleans are written as they are, text is formula-guarded and quoted when needed. */
export function csvCell(value: CsvCell): string {
  if (value === null) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

/** One CSV line of cells, without its line ending. */
export function csvLine(cells: readonly CsvCell[]): string {
  return cells.map(csvCell).join(',');
}

/** A CSV document: the header line, then one line per row, each ending in CRLF. */
export function csvDocument(columns: readonly string[], rows: readonly (readonly CsvCell[])[]): string {
  return `${[csvLine(columns), ...rows.map(csvLine)].join('\r\n')}\r\n`;
}
