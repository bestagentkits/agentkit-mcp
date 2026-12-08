import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '../../src/artifacts/artifact-service.js';
import { createFsArtifactStorage } from '../../src/artifacts/fs-storage.js';
import {
  type ArtifactStorage,
  createR2ArtifactStorage,
  type R2BucketLike,
  type R2ObjectBodyLike,
} from '../../src/artifacts/storage.js';

/**
 * An in-memory stand-in for a Workers R2 bucket binding: it keeps objects in a Map and, like R2,
 * refuses a put whose `sha256` option does not match the bytes.
 */
export function memoryR2Bucket() {
  const objects = new Map<string, Uint8Array>();
  const calls = { put: 0, get: 0, delete: 0 };
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      calls.put += 1;
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
      if (options?.sha256 && (await sha256Hex(bytes)) !== options.sha256) {
        throw new Error('put: the SHA-256 does not match');
      }
      objects.set(key, bytes);
      return {};
    },
    async get(key) {
      calls.get += 1;
      const bytes = objects.get(key);
      if (!bytes) return null;
      const object: R2ObjectBodyLike = {
        size: bytes.byteLength,
        body: new Response(new Uint8Array(bytes)).body as ReadableStream<Uint8Array>,
        arrayBuffer: async () => bytes.slice().buffer,
      };
      return object;
    },
    async delete(keys) {
      calls.delete += 1;
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  };
  return { bucket, objects, calls };
}

/** Storage under test plus a way to count what it holds and to clean up. */
export interface StorageFixture {
  kind: 'r2' | 'filesystem';
  storage: ArtifactStorage;
  /** Objects currently stored. */
  count(): Promise<number>;
  cleanup(): void;
}

export function r2Fixture(): StorageFixture {
  const { bucket, objects } = memoryR2Bucket();
  return {
    kind: 'r2',
    storage: createR2ArtifactStorage(bucket),
    count: async () => objects.size,
    cleanup: () => undefined,
  };
}

export async function fsFixture(): Promise<StorageFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'akmcp-artifacts-'));
  const storage = await createFsArtifactStorage(dir);
  const keys = new Set<string>();
  // Count through the adapter itself: every key written and not yet deleted that still opens.
  const tracked: ArtifactStorage = {
    kind: storage.kind,
    async put(key, bytes, sha256) {
      await storage.put(key, bytes, sha256);
      keys.add(key);
    },
    read: (key) => storage.read(key),
    open: (key) => storage.open(key),
    async delete(list) {
      await storage.delete(list);
      for (const key of list) keys.delete(key);
    },
  };
  return {
    kind: 'filesystem',
    storage: tracked,
    async count() {
      let found = 0;
      for (const key of keys) if (await storage.read(key)) found += 1;
      return found;
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export const STORAGE_FIXTURES: readonly [string, () => Promise<StorageFixture>][] = [
  ['r2', async () => r2Fixture()],
  ['filesystem', fsFixture],
];
