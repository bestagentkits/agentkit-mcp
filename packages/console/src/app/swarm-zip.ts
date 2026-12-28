import { downloadZip } from 'client-zip';
import { fileName, type SwarmFile } from './swarm.js';

export function readyOutputs(files: readonly SwarmFile[]) {
  return files.flatMap((file) =>
    file.direction === 'output' && file.state === 'ready' && file.artifactId
      ? [{ id: file.artifactId, name: fileName(file), bytes: file.bytes, expiresAt: file.expiresAt }]
      : [],
  );
}

/** Package only the authorized outputs, one fresh read at a time. A failed read discards the entire ZIP. */
export async function outputZip(
  outputs: ReturnType<typeof readyOutputs>,
  read: (id: string) => Promise<ArrayBuffer>,
  signal: AbortSignal,
): Promise<Blob> {
  if (!outputs.length) throw new Error('No outputs');
  const check = () => {
    signal.throwIfAborted();
    if (outputs.some(({ expiresAt }) => expiresAt !== null && expiresAt <= Date.now())) throw new Error('File expired');
  };
  async function* entries() {
    for (const [index, file] of outputs.entries()) {
      check();
      const input = await read(file.id);
      check();
      if (input.byteLength !== file.bytes) throw new Error('Incomplete file');
      // A numeric prefix separates even identical or case-insensitively equal basenames.
      yield { name: `${index + 1}-${file.name}`, input };
    }
  }
  const zip = await downloadZip(entries()).blob();
  check();
  return zip;
}
