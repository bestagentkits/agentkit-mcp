import type { ArtifactRef, ArtifactStore } from '@agentkit-mcp/swarm';

/** A Durable Object row holds at most 2 MB. */
const CHUNK_BYTES = 1_000_000;
export const MAX_ARTIFACT_BYTES = 10_000_000;
const MAX_RUN_BYTES = 200_000_000;

/** The outputs of one run in that run's own SQLite, deleted with it. */
export class SqlArtifactStore implements ArtifactStore {
  private readonly storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS swarm_content (
      id TEXT NOT NULL, part INTEGER NOT NULL, content BLOB NOT NULL, PRIMARY KEY (id, part))`);
  }

  async put(
    scope: { runId: string; assignmentId: string },
    artifact: { kind: ArtifactRef['kind']; mediaType: string; content: Uint8Array },
  ): Promise<ArtifactRef> {
    const { kind, mediaType, content } = artifact;
    if (content.byteLength > MAX_ARTIFACT_BYTES) throw new Error('The artifact is too large');
    const digest = await sha256(content);
    const id = `${scope.assignmentId.slice(0, 64)}.${kind}.${digest.slice(0, 32)}`;
    const { sql } = this.storage;
    this.storage.transactionSync(() => {
      sql.exec('DELETE FROM swarm_content WHERE id = ?', id);
      const { used } = sql
        .exec<{ used: number }>('SELECT COALESCE(SUM(LENGTH(content)), 0) AS used FROM swarm_content')
        .one();
      if (used + content.byteLength > MAX_RUN_BYTES) throw new Error('The run stores too much output');
      for (let part = 0; part === 0 || part * CHUNK_BYTES < content.byteLength; part += 1) {
        const chunk = content.slice(part * CHUNK_BYTES, (part + 1) * CHUNK_BYTES);
        sql.exec('INSERT INTO swarm_content VALUES (?, ?, ?)', id, part, chunk.buffer as ArrayBuffer);
      }
    });
    return { id, kind, mediaType, bytes: content.byteLength, sha256: digest };
  }

  async get(_scope: { runId: string }, ref: ArtifactRef): Promise<Uint8Array | null> {
    const parts = this.storage.sql
      .exec<{ content: ArrayBuffer }>('SELECT content FROM swarm_content WHERE id = ? ORDER BY part', ref.id)
      .toArray();
    if (parts.length === 0) return null;
    const content = new Uint8Array(await new Blob(parts.map((row) => row.content)).arrayBuffer());
    return (await sha256(content)) === ref.sha256 ? content : null;
  }

  async deleteRun(): Promise<void> {
    this.storage.sql.exec('DELETE FROM swarm_content');
  }
}

export async function sha256(content: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(content)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
