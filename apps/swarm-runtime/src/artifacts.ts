import type { ArtifactRef } from '@agentkit-mcp/swarm';

/** A Durable Object row holds at most 2 MB. */
const CHUNK_BYTES = 1_000_000;
export const MAX_ARTIFACT_BYTES = 10_000_000;
const MAX_RUN_BYTES = 200_000_000;
/** Automatic saves of large changes must leave room for the results of the run. */
const MAX_AUTOMATIC_BYTES = MAX_RUN_BYTES / 2;

export class TooLarge extends Error {}

/** The reference of an output. The same content of the same attempt always has the same one. */
export async function describeArtifact(
  attemptId: string,
  { kind, mediaType, content }: { kind: ArtifactRef['kind']; mediaType: string; content: Uint8Array },
): Promise<ArtifactRef> {
  const digest = await sha256(content);
  const id = `${attemptId.slice(0, 64)}.${kind}.${digest.slice(0, 32)}`;
  return { id, kind, mediaType, bytes: content.byteLength, sha256: digest };
}

/** The bytes of one run, inputs and outputs, in that run's own SQLite. */
export class ContentStore {
  private readonly storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS swarm_content (
      id TEXT NOT NULL, part INTEGER NOT NULL, content BLOB NOT NULL, PRIMARY KEY (id, part))`);
  }

  /** Does not pause, so that a caller can store the bytes together with its own note of them. */
  put(id: string, content: Uint8Array, isAutomatic = false): void {
    if (content.byteLength > MAX_ARTIFACT_BYTES) throw new TooLarge('The file is too large');
    const { sql } = this.storage;
    this.storage.transactionSync(() => {
      sql.exec('DELETE FROM swarm_content WHERE id = ?', id);
      const { used } = sql
        .exec<{ used: number }>('SELECT COALESCE(SUM(LENGTH(content)), 0) AS used FROM swarm_content')
        .one();
      if (used + content.byteLength > (isAutomatic ? MAX_AUTOMATIC_BYTES : MAX_RUN_BYTES))
        throw new TooLarge('The run stores too much');
      for (let part = 0; part === 0 || part * CHUNK_BYTES < content.byteLength; part += 1) {
        const chunk = content.slice(part * CHUNK_BYTES, (part + 1) * CHUNK_BYTES);
        sql.exec('INSERT INTO swarm_content VALUES (?, ?, ?)', id, part, chunk.buffer as ArrayBuffer);
      }
    });
  }

  /** Null when the bytes are gone or are not the ones that were described. */
  async get(id: string, digest: string): Promise<Uint8Array | null> {
    const parts = this.storage.sql
      .exec<{ content: ArrayBuffer }>('SELECT content FROM swarm_content WHERE id = ? ORDER BY part', id)
      .toArray();
    if (parts.length === 0) return null;
    const content = new Uint8Array(await new Blob(parts.map((row) => row.content)).arrayBuffer());
    return (await sha256(content)) === digest ? content : null;
  }

  /** Delete everything. Whether there was anything. */
  clear(): boolean {
    const { sql } = this.storage;
    const { n } = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM swarm_content').one();
    sql.exec('DELETE FROM swarm_content');
    return n > 0;
  }
}

export async function sha256(content: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(content)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
