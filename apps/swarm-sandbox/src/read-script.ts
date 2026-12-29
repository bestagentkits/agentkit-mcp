// One command inside the sandbox. The normal command wrapper reaps sibling processes, so multiple
// parallel container.exec calls would kill one another. Paths and limits are data arguments only.
// Scan to EOF to reject binary or malformed input even beyond the selected range; keep only one page.
export const READ_RANGES = String.raw`
const fs = require('node:fs/promises');
const path = require('node:path');
const [items, chars, bytes, max] = JSON.parse(process.argv[1]);
async function page({path: file, offset}) {
  const real = await fs.realpath(file);
  if (!real.startsWith(process.cwd() + path.sep)) throw Error();
  const info = await fs.stat(real);
  if (!info.isFile() || info.size > max) throw Error();
  const handle = await fs.open(real, 'r');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const buf = Buffer.alloc(65536);
  let total = 0, start = offset, text = '', seen = 0;
  try {
    for (;;) {
      const {bytesRead} = await handle.read(buf);
      seen += bytesRead;
      if (seen > max) throw Error();
      const chunk = decoder.decode(buf.subarray(0, bytesRead), {stream: bytesRead > 0});
      if (chunk.includes('\0')) throw Error();
      if (total + chunk.length > start && text.length < chars) {
        let from = Math.max(0, start - total);
        if (from && /[\uDC00-\uDFFF]/.test(chunk[from])) { from--; start--; }
        text += chunk.slice(from, from + chars - text.length);
      }
      total += chunk.length;
      if (!bytesRead) break;
    }
  } finally {
    await handle.close();
  }
  while (Buffer.byteLength(JSON.stringify(text)) > bytes) text = text.slice(0, text.length >> 1);
  if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0,-1);
  start = Math.min(start, total);
  const next = start + text.length;
  return {text, start, next, truncated: next < total};
}
Promise.all(items.map(page)).then(
  pages => process.stdout.write(JSON.stringify(pages)),
  () => {process.exitCode = 1;}
);`;
