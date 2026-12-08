import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { type ArtifactStorage, assertStorageKey, newStorageKey } from './storage.js';

/**
 * Artifacts in a directory of the Node/VPS host (`ARTIFACTS_DIR`). Not exported from the package
 * root, so Worker bundles never import `node:fs`.
 *
 * Paths come only from gateway-generated keys (64 hex characters, checked on every call), laid out
 * as `<root>/<first two characters>/<key>`, and every resolved path is checked to stay under the
 * real root, so no input can traverse out of it. Files and directories are owner-only. A write goes
 * to a fresh temporary name opened exclusively and is renamed into place, so a reader never sees a
 * partial object and an interrupted write leaves only a temporary file (removed on failure). Reads
 * refuse to follow a symlink at the object path.
 */

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export async function createFsArtifactStorage(directory: string): Promise<ArtifactStorage> {
  if (!directory.trim()) throw new Error('ARTIFACTS_DIR must name a directory');
  await mkdir(directory, { recursive: true, mode: DIR_MODE });
  const root = await realpath(directory);
  if (!(await stat(root)).isDirectory()) throw new Error('ARTIFACTS_DIR must name a directory');

  function pathOf(key: string): { dir: string; file: string } {
    assertStorageKey(key);
    const dir = join(root, key.slice(0, 2));
    const file = join(dir, key);
    if (!file.startsWith(`${root}${sep}`)) throw new Error('artifact path escaped the storage root');
    return { dir, file };
  }

  async function openForRead(key: string) {
    const { file } = pathOf(key);
    try {
      return await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return null;
      throw error;
    }
  }

  return {
    kind: 'filesystem',
    async put(key, bytes) {
      const { dir, file } = pathOf(key);
      await mkdir(dir, { recursive: true, mode: DIR_MODE });
      const temporary = join(dir, `.${key}.${newStorageKey().slice(0, 16)}.tmp`);
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, FILE_MODE);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
      await handle.close();
      try {
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    },
    async read(key) {
      const handle = await openForRead(key);
      if (!handle) return null;
      try {
        return new Uint8Array(await handle.readFile());
      } finally {
        await handle.close();
      }
    },
    async open(key) {
      const handle = await openForRead(key);
      if (!handle) return null;
      try {
        const { size } = await handle.stat();
        const stream = handle.createReadStream({ autoClose: true });
        // Node types its web stream apart from the global one; the runtime object is the same.
        return { body: Readable.toWeb(stream) as ReadableStream<Uint8Array>, size };
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }
    },
    async delete(keys) {
      for (const key of keys) await rm(pathOf(key).file, { force: true });
    },
  };
}
