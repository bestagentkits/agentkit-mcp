import { downloadZip } from 'client-zip';

/** The gateway's limit for one upload request. */
export const MAX_UPLOAD_BYTES = 10 * (1 << 20);

const SKIPPED = new Set(['.git', '.hg', '.svn', 'node_modules', '__pycache__', '__MACOSX', '.DS_Store', 'Thumbs.db']);

/** One file of a picked or dropped folder, with its path from that folder's parent. */
export interface PickedFile {
  path: string;
  file: File;
}

/** One request's worth of upload: a zip the person chose, or a folder the console zips. */
export type UploadItem = { label: string; file: File } | { label: string; folder: PickedFile[] };

export const isArchive = (name: string) => /\.(zip|skill)$/i.test(name);

const kept = (path: string) => !path.split('/').some((part) => SKIPPED.has(part) || part.startsWith('._'));

/** Group picked files by their top folder; loose archives are their own item, other loose files are left out. */
export function toItems(files: readonly PickedFile[]): { items: UploadItem[]; ignored: string[] } {
  const folders = new Map<string, PickedFile[]>();
  const items: UploadItem[] = [];
  const ignored: string[] = [];
  for (const picked of files) {
    if (!kept(picked.path)) continue;
    const slash = picked.path.indexOf('/');
    if (slash > 0) {
      const top = picked.path.slice(0, slash);
      const group = folders.get(top);
      if (group) group.push(picked);
      else folders.set(top, [picked]);
    } else if (isArchive(picked.path)) items.push({ label: picked.path, file: picked.file });
    else ignored.push(picked.path);
  }
  for (const [label, folder] of folders) items.push({ label, folder });
  return { items, ignored };
}

/** The bytes to send for an item. */
export async function archiveOf(item: UploadItem): Promise<Blob> {
  if ('file' in item) return item.file;
  const entries = item.folder.map(({ path, file }) => ({ name: path, input: file, lastModified: file.lastModified }));
  return downloadZip(entries).blob();
}

async function childrenOf(directory: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = directory.createReader();
  const all: FileSystemEntry[] = [];
  // A browser answers a folder in batches, ending with an empty one.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return all;
    all.push(...batch);
  }
}

async function walk(entry: FileSystemEntry, prefix: string, out: PickedFile[]): Promise<void> {
  const path = prefix + entry.name;
  if (!kept(path)) return;
  if (out.length > 5000) throw new Error('too many files');
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ path, file });
  } else {
    for (const child of await childrenOf(entry as FileSystemDirectoryEntry)) await walk(child, `${path}/`, out);
  }
}

/** Everything dropped on the page: any mix of files and folders. */
export async function droppedFiles(data: DataTransfer): Promise<PickedFile[]> {
  // Entries must be taken before the first await: the browser empties the list after the event.
  const entries = [...data.items].map((item) => item.webkitGetAsEntry?.() ?? null);
  const plain = [...data.files];
  const out: PickedFile[] = [];
  if (!entries.some(Boolean)) return plain.map((file) => ({ path: file.name, file }));
  for (const entry of entries) if (entry) await walk(entry, '', out);
  return out;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const fileCount = (n: number) => (n === 1 ? '1 file' : `${n} files`);
