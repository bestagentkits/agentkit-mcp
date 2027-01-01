import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { DocumentParser } from '../src/documents.js';

const image = fileURLToPath(new URL('../image/document.py', import.meta.url));

describe('disposable document parser', () => {
  it('denies network and credentials, uses the fixed command and destroys the container after one input', async () => {
    const data = { version: 'text-v1', mediaType: 'application/pdf', pages: ['Release notes'] };
    const box = {
      start: vi.fn(),
      setInactivityTimeout: vi.fn(),
      destroy: vi.fn(),
      images: { parser: 'pinned' },
      running: false,
      exec: vi.fn(async () => ({ stdout: new Response(JSON.stringify(data)).body, exitCode: Promise.resolve(0) })),
    };
    const parser = new DocumentParser({ container: box } as never, {});
    expect(await parser.extract('application/pdf', Uint8Array.of(42))).toEqual(data);
    expect(box.start).toHaveBeenCalledWith(expect.objectContaining({ enableInternet: false, image: 'pinned' }));
    expect(box.exec).toHaveBeenCalledWith(
      ['/usr/bin/python3', '-I', '/opt/document.py', 'application/pdf'],
      expect.objectContaining({ env: {}, stderr: 'ignore', user: 'node' }),
    );
    expect(box.destroy).toHaveBeenCalledOnce();
    expect(await parser.extract('application/pdf', Uint8Array.of(42))).toBeNull();
  });
  it('terminates a parser that exceeds the result budget', async () => {
    const box = {
      start: vi.fn(),
      setInactivityTimeout: vi.fn(),
      destroy: vi.fn(),
      images: { parser: 'pinned' },
      running: false,
      exec: vi.fn(async () => ({ stdout: new Response('x'.repeat(300_000)).body, exitCode: Promise.resolve(0) })),
    };
    const parser = new DocumentParser({ container: box } as never, {});
    expect(await parser.extract('application/pdf', Uint8Array.of(42))).toBeNull();
    expect(box.destroy).toHaveBeenCalledOnce();
  });
});

const native =
  spawnSync('python3', [
    '-I',
    '-c',
    `
from PIL import Image, ImageFont
ImageFont.truetype('DejaVuSans.ttf',56)
from reportlab.pdfgen import canvas
from pathlib import Path
assert all(Path('/usr/bin/'+s).is_file() for s in ['tesseract','pdfinfo','pdftotext'])
`,
  ]).status === 0;
const sample = (script: string) => {
  const result = spawnSync('python3', ['-I', '-c', `import sys\n${script}`], { timeout: 5000 });
  if (result.status !== 0) throw Error('Failed to construct synthetic input');
  return result.stdout;
};
const extract = (kind: string, input: Uint8Array) => {
  const reply = spawnSync('python3', ['-I', image, kind], { input, timeout: 15000 });
  if (reply.status !== 0) return null;
  return JSON.parse(reply.stdout.toString());
};
const pdf = (pages: number, encrypted = false) =>
  sample(`
from reportlab.pdfgen import canvas
doc=canvas.Canvas(sys.stdout.buffer,encrypt=${encrypted ? '"passphrase"' : 'None'})
for i in range(${pages}):
    doc.drawString(10,100,'Build check '+str(i+1))
    doc.showPage()
doc.save()
`);

// CI installs the tools and sets this, so a missing tool fails there instead of skipping.
const required = process.env.REQUIRE_NATIVE_PARSER === '1';

describe.skipIf(!native && !required)('native offline parser with synthetic documents', () => {
  it('preserves page boundaries and rejects an encrypted, oversized or malformed PDF', () => {
    expect(extract('application/pdf', pdf(2))).toMatchObject({ pages: ['Build check 1', 'Build check 2'] });
    expect(extract('application/pdf', pdf(1, true))).toBeNull();
    expect(extract('application/pdf', pdf(21))).toBeNull();
    expect(extract('application/pdf', Buffer.from('%PDF-1.6\nmalformed\n%%EOF'))).toBeNull();
  }, 20000);
  it('recovers screenshot text and rejects mislabeled or oversized images', () => {
    const screen = sample(`
from PIL import Image, ImageDraw, ImageFont
im=Image.new('RGB',(650,120),'white')
ImageDraw.Draw(im).text((18,14),'Build Passed',font=ImageFont.truetype('DejaVuSans.ttf',56),fill='black')
im.save(sys.stdout.buffer,'PNG')
`);
    expect(extract('image/png', screen)).toMatchObject({ pages: ['Build Passed'], pixels: 78000 });
    expect(extract('image/jpeg', screen)).toBeNull();
    expect(
      extract('image/png', sample("from PIL import Image;Image.new('L',(4000,3001)).save(sys.stdout.buffer,'PNG')")),
    ).toBeNull();
  }, 20000);
});
