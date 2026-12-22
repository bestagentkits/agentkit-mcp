import { concat, fromByteString, hexDigest, toByteString } from './bytes.js';
import { type FileChange, invalid } from './patch.js';

export interface TreeEntry {
  path: string;
  mode: string;
  sha: string;
}

export function blobSha(content: Uint8Array): Promise<string> {
  return objectSha('blob', content);
}

/**
 * The id of the tree that `changes` turn `root` into, or null when nothing would be left. Knowing it
 * before the first write proves that GitHub builds exactly the reviewed change. A file that is not in
 * the base as the patch says is refused. `unchanged` receives the content id of files whose mode alone
 * changes, which the patch does not name.
 */
export function changedTree(
  root: string,
  changes: readonly FileChange[],
  readTree: (sha: string) => Promise<TreeEntry[]>,
  unchanged: Map<string, string>,
): Promise<string | null> {
  return rewrite(
    root,
    changes.map((change) => ({ names: change.path.split('/'), change })),
    readTree,
    unchanged,
  );
}

interface Step {
  names: string[];
  change: FileChange;
}

async function rewrite(
  tree: string | null,
  steps: Step[],
  readTree: (sha: string) => Promise<TreeEntry[]>,
  unchanged: Map<string, string>,
): Promise<string | null> {
  const entries = new Map((tree ? await readTree(tree) : []).map((entry) => [entry.path, entry]));
  const byName = new Map<string, { leaf?: FileChange; inside: Step[] }>();
  for (const { names, change } of steps) {
    const [name = '', ...rest] = names;
    const group = byName.get(name) ?? { inside: [] };
    if (rest.length > 0) group.inside.push({ names: rest, change });
    else group.leaf = change;
    byName.set(name, group);
  }
  await Promise.all(
    [...byName].map(async ([name, { leaf, inside }]) => {
      const entry = entries.get(name);
      if (leaf?.old) {
        if (entry?.mode !== leaf.old.mode || entry.sha !== (leaf.old.sha ?? entry.sha)) throw invalid();
        unchanged.set(leaf.path, entry.sha);
        entries.delete(name);
      }
      if (inside.length > 0) {
        const folder = entries.get(name);
        if (folder && !isFolder(folder)) throw invalid();
        const sha = await rewrite(folder?.sha ?? null, inside, readTree, unchanged);
        if (sha) entries.set(name, { path: name, mode: '40000', sha });
        else entries.delete(name);
      }
      if (leaf?.new) {
        const sha = leaf.new.sha ?? entry?.sha;
        if (!sha || entries.has(name)) throw invalid();
        entries.set(name, { path: name, mode: leaf.new.mode, sha });
      }
    }),
  );
  return entries.size > 0 ? treeSha([...entries.values()]) : null;
}

function isFolder({ mode }: TreeEntry): boolean {
  return mode === '40000' || mode === '040000';
}

function treeSha(entries: TreeEntry[]): Promise<string> {
  const rows = entries.map((entry) => {
    const name = toByteString(new TextEncoder().encode(entry.path));
    const id = String.fromCharCode(...(entry.sha.match(/../g) ?? []).map((hex) => Number.parseInt(hex, 16)));
    const mode = isFolder(entry) ? '40000' : entry.mode;
    // Git orders by bytes and compares a folder as if its name ended with a slash.
    return { order: isFolder(entry) ? `${name}/` : name, row: `${mode} ${name}\0${id}` };
  });
  rows.sort((a, b) => (a.order < b.order ? -1 : 1));
  return objectSha('tree', fromByteString(rows.map(({ row }) => row).join('')));
}

function objectSha(type: 'blob' | 'tree', content: Uint8Array): Promise<string> {
  return hexDigest('SHA-1', concat([new TextEncoder().encode(`${type} ${content.byteLength}\0`), content]));
}
