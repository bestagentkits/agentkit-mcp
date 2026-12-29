/** Limits include space for RPC metadata and for the agent's continuation instructions. */
export const READ_LIMITS = { items: 3, characters: 48_000, bytes: 256 * 1024, itemBytes: 80 * 1024 } as const;

export interface ReadRange {
  /** null for the already screened workspace diff. */
  path: string | null;
  /** Like Pi's existing offset, a UTF-16 index into decoded text, never a byte offset. */
  offset: number;
}
export interface ReadPage {
  text: string;
  start: number;
  next: number;
  truncated: boolean;
}
export interface ReadBatch {
  revision: string;
  pages: ReadPage[];
}

export function validRanges(items: readonly ReadRange[]): boolean {
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    items.length <= READ_LIMITS.items &&
    items.every(
      (item) =>
        item &&
        Number.isSafeInteger(item.offset) &&
        item.offset >= 0 &&
        (item.path === null ||
          (typeof item.path === 'string' &&
            item.path.length > 0 &&
            item.path.length <= 4096 &&
            !/[\0\r\n]/.test(item.path))),
    )
  );
}

/** Bound even JSON-escaped control characters and never split a surrogate pair. */
export function textRange(text: string, offset: number, items: number): ReadPage {
  let start = Math.min(offset, text.length);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
  let next = Math.min(text.length, start + Math.floor(READ_LIMITS.characters / items));
  const encode = new TextEncoder();
  while (true) {
    if (/[\uDC00-\uDFFF]/.test(text.charAt(next))) next--;
    const part = text.slice(start, next);
    if (encode.encode(JSON.stringify(part)).byteLength <= READ_LIMITS.itemBytes)
      return { text: part, start, next, truncated: next < text.length };
    next = start + Math.floor((next - start) / 2);
  }
}
