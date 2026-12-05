import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/artifacts/artifact-service.js';
import { createFsArtifactStorage } from '../../src/artifacts/fs-storage.js';
import { createR2ArtifactStorage, InvalidStorageKeyError, newStorageKey } from '../../src/artifacts/storage.js';
import { memoryR2Bucket } from './artifact-fixtures.js';

const BYTES = new TextEncoder().encode('stored bytes');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'akmcp-fs-storage-'));
  dirs.push(dir);
  return dir;
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe('storage keys', () => {
  it('generates fresh 64-hex keys and refuses anything else on every adapter', async () => {
    const a = newStorageKey();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newStorageKey()).not.toBe(a);
    const r2 = createR2ArtifactStorage(memoryR2Bucket().bucket);
    const fs = await createFsArtifactStorage(tempDir());
    for (const storage of [r2, fs]) {
      for (const bad of ['../etc/passwd', `${a.slice(0, 63)}/`, a.toUpperCase(), '', `${a}0`]) {
        await expect(storage.put(bad, BYTES, await sha256Hex(BYTES))).rejects.toBeInstanceOf(InvalidStorageKeyError);
        await expect(storage.read(bad)).rejects.toBeInstanceOf(InvalidStorageKeyError);
        await expect(storage.delete([bad])).rejects.toBeInstanceOf(InvalidStorageKeyError);
      }
    }
  });
});

describe('R2 adapter', () => {
  it('writes with the digest and a neutral type, reads, streams and deletes in batches', async () => {
    const { bucket, objects, calls } = memoryR2Bucket();
    const puts: unknown[] = [];
    const storage = createR2ArtifactStorage({
      ...bucket,
      put: (key, value, options) => {
        puts.push(options);
        return bucket.put(key, value, options);
      },
    });
    const key = newStorageKey();
    const sha256 = await sha256Hex(BYTES);
    await storage.put(key, BYTES, sha256);
    expect(puts).toEqual([{ sha256, httpMetadata: { contentType: 'application/octet-stream' } }]);
    expect(await storage.read(key)).toEqual(BYTES);
    const opened = await storage.open(key);
    expect(opened?.size).toBe(BYTES.byteLength);
    expect(await text(opened?.body as ReadableStream<Uint8Array>)).toBe('stored bytes');
    // R2 refuses bytes that do not match the digest.
    await expect(storage.put(newStorageKey(), BYTES, '0'.repeat(64))).rejects.toThrow();

    const many = Array.from({ length: 1001 }, () => newStorageKey());
    await storage.delete([key, ...many]);
    expect(objects.size).toBe(0);
    expect(calls.delete).toBe(2);
    expect(await storage.read(key)).toBeNull();
  });
});

describe('filesystem adapter', () => {
  it('lays objects out under the root, owner-only, and reads them back', async () => {
    const root = tempDir();
    const storage = await createFsArtifactStorage(join(root, 'nested', 'artifacts'));
    const key = newStorageKey();
    await storage.put(key, BYTES, await sha256Hex(BYTES));
    const file = join(root, 'nested', 'artifacts', key.slice(0, 2), key);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, 'nested', 'artifacts', key.slice(0, 2))).mode & 0o777).toBe(0o700);
    expect(await storage.read(key)).toEqual(BYTES);
    const opened = await storage.open(key);
    expect(opened?.size).toBe(BYTES.byteLength);
    expect(await text(opened?.body as ReadableStream<Uint8Array>)).toBe('stored bytes');
    // No temporary file is left behind.
    expect(readdirSync(join(root, 'nested', 'artifacts', key.slice(0, 2)))).toEqual([key]);
    await storage.delete([key, newStorageKey()]);
    expect(await storage.read(key)).toBeNull();
    expect(await storage.open(key)).toBeNull();
  });

  it('refuses to follow a symlink planted at an object path', async () => {
    const root = tempDir();
    const outside = join(tempDir(), 'secret.txt');
    writeFileSync(outside, 'outside the root');
    const storage = await createFsArtifactStorage(root);
    const key = newStorageKey();
    mkdirSync(join(root, key.slice(0, 2)), { recursive: true });
    symlinkSync(outside, join(root, key.slice(0, 2), key));
    await expect(storage.read(key)).rejects.toThrow();
    await expect(storage.open(key)).rejects.toThrow();
  });

  it('refuses an empty directory setting', async () => {
    await expect(createFsArtifactStorage('  ')).rejects.toThrow('ARTIFACTS_DIR');
  });
});
