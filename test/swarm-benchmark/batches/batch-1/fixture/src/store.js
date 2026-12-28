import { readFile, rename, writeFile } from 'node:fs/promises';

export function emptyState() {
  return { nextId: 1, items: [], members: [], loans: [], holds: [] };
}

/** Keeps the state in memory. Every load and save copies it, like a file would. */
export function memoryBackend(initial = emptyState()) {
  let current = structuredClone(initial);
  return {
    load: async () => structuredClone(current),
    save: async (state) => {
      current = structuredClone(state);
    },
  };
}

export function fileBackend(path) {
  return {
    async load() {
      try {
        return JSON.parse(await readFile(path, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return emptyState();
        throw error;
      }
    },
    async save(state) {
      await writeFile(`${path}.new`, JSON.stringify(state, null, 2));
      await rename(`${path}.new`, path);
    },
  };
}

export function createStore(backend) {
  return {
    read: () => backend.load(),
    save: (state) => backend.save(state),
    /** Loads the state, lets `change` edit it and saves it. Answers what `change` returns. */
    async update(change) {
      const state = await backend.load();
      const result = await change(state);
      await backend.save(state);
      return result;
    },
  };
}
