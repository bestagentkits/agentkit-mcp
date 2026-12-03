/** Deterministic lexical ranking (Okapi BM25). Pure, no model, no network. */
export interface Bm25Document<T> {
  item: T;
  /** Weighted fields: each field's tokens count `weight` times toward term frequency. */
  fields: readonly { text: string; weight: number }[];
}

export interface Bm25Hit<T> {
  item: T;
  score: number;
}

const K1 = 1.2;
const B = 0.75;

/** Lowercase word tokens; snake_case, kebab-case, dotted and camelCase names split into words. */
export function tokenize(text: string): string[] {
  return text
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

/**
 * Rank documents for a query with BM25 (k1 = 1.2, b = 0.75). Only documents matching at least one
 * query term are returned, best first. Callers break ties deterministically via `order`.
 */
export function rankBm25<T>(
  documents: readonly Bm25Document<T>[],
  query: string,
  order: (a: T, b: T) => number,
): Bm25Hit<T>[] {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || documents.length === 0) return [];
  const indexed = documents.map((doc) => {
    const frequencies = new Map<string, number>();
    let length = 0;
    for (const field of doc.fields) {
      for (const token of tokenize(field.text)) {
        frequencies.set(token, (frequencies.get(token) ?? 0) + field.weight);
        length += field.weight;
      }
    }
    return { item: doc.item, frequencies, length };
  });
  const averageLength = indexed.reduce((sum, doc) => sum + doc.length, 0) / indexed.length || 1;
  const idf = new Map(
    terms.map((term) => {
      const containing = indexed.filter((doc) => doc.frequencies.has(term)).length;
      return [term, Math.log(1 + (indexed.length - containing + 0.5) / (containing + 0.5))];
    }),
  );
  const hits: Bm25Hit<T>[] = [];
  for (const doc of indexed) {
    let score = 0;
    for (const term of terms) {
      const tf = doc.frequencies.get(term);
      if (!tf) continue;
      const norm = tf + K1 * (1 - B + (B * doc.length) / averageLength);
      score += (idf.get(term) ?? 0) * ((tf * (K1 + 1)) / norm);
    }
    if (score > 0) hits.push({ item: doc.item, score });
  }
  return hits.sort((a, b) => b.score - a.score || order(a.item, b.item));
}
