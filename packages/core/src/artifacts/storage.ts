/**
 * Where artifact bytes live. Two adapters implement it: Cloudflare R2 through a Worker binding
 * ({@link createR2ArtifactStorage}) and a directory on the Node/VPS host (`fs-storage.ts`, a separate
 * entry point so Worker bundles never import `node:fs`). Every object is addressed by a key the
 * gateway generates itself (64 lowercase hex characters from 32 random bytes): never a filename, a
 * digest or anything a caller chose, so no key can be guessed, reused across tenants or used to
 * escape the storage root.
 */

export type ArtifactStorageKind = 'r2' | 'filesystem';

export interface StoredObject {
  body: ReadableStream<Uint8Array>;
  size: number;
}

export interface ArtifactStorage {
  readonly kind: ArtifactStorageKind;
  /** Store `bytes` under `key`. `sha256` (hex) lets a backend that can verify the bytes do so. */
  put(key: string, bytes: Uint8Array, sha256: string): Promise<void>;
  /** The whole object, or null when it does not exist. */
  read(key: string): Promise<Uint8Array | null>;
  /** The object as a stream, or null when it does not exist. */
  open(key: string): Promise<StoredObject | null>;
  /** Delete every key that exists; missing keys are ignored. */
  delete(keys: readonly string[]): Promise<void>;
}

/** Longest the gateway waits for one storage call of a background step. The call itself may still take effect later. */
export const STORAGE_TIMEOUT_MS = 25_000;

/** `call`, or a rejection once it took {@link STORAGE_TIMEOUT_MS}. */
export async function inTime<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Storage did not answer in time')), STORAGE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The only key shape any adapter accepts. */
export const STORAGE_KEY = /^[0-9a-f]{64}$/;

export class InvalidStorageKeyError extends Error {
  override name = 'InvalidStorageKeyError';
  constructor() {
    super('artifact storage keys are 64 lowercase hex characters');
  }
}

export function assertStorageKey(key: string): void {
  if (!STORAGE_KEY.test(key)) throw new InvalidStorageKeyError();
}

/** A new random storage key. Call it per object, never at module load. */
export function newStorageKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The part of a Workers R2 object body this adapter reads. */
export interface R2ObjectBodyLike {
  readonly size: number;
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** The part of a Workers `R2Bucket` binding this adapter uses. */
export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array,
    options?: { sha256?: string; httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(keys: string | string[]): Promise<void>;
}

/** R2 deletes at most this many keys in one call. */
const R2_DELETE_BATCH = 1000;

/**
 * Artifacts in an R2 bucket. Objects are written with their SHA-256, so R2 itself refuses bytes that
 * do not match, and always as `application/octet-stream`: the bucket never serves a type a caller
 * chose. Every operation is one binding call (a delete of up to 1,000 keys included).
 */
export function createR2ArtifactStorage(bucket: R2BucketLike): ArtifactStorage {
  return {
    kind: 'r2',
    async put(key, bytes, sha256) {
      assertStorageKey(key);
      await bucket.put(key, bytes, { sha256, httpMetadata: { contentType: 'application/octet-stream' } });
    },
    async read(key) {
      assertStorageKey(key);
      const object = await bucket.get(key);
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
    async open(key) {
      assertStorageKey(key);
      const object = await bucket.get(key);
      return object ? { body: object.body, size: object.size } : null;
    },
    async delete(keys) {
      for (const key of keys) assertStorageKey(key);
      for (let start = 0; start < keys.length; start += R2_DELETE_BATCH) {
        await bucket.delete(keys.slice(start, start + R2_DELETE_BATCH));
      }
    },
  };
}
