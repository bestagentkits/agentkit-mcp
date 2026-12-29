// Builds the web console into one generated module (generated/console-assets.js) holding the HTML
// shell and the content-hashed script and stylesheet. Runtime adapters import that module, so the
// Worker and the Node bundle serve identical bytes from memory; nothing is fetched from a CDN.
// Same inputs give the same output (esbuild is deterministic and keys are written sorted).
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = dirname(fileURLToPath(import.meta.url));
export const ASSETS_MODULE = join(ROOT, 'generated', 'console-assets.js');
const zipLicense = readFileSync(new URL('./LICENSE.txt', import.meta.resolve('client-zip')), 'utf8');
const BANNER =
  '/*! AgentKit MCP console, Apache-2.0. Bundles Preact (https://preactjs.com), MIT License, Copyright (c) 2015-present Jason Miller. */' +
  `\n/*! client-zip: ${zipLicense} */`;

const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webp': 'image/webp',
};
const BINARY = new Set(['.woff2', '.png', '.webp']);

/**
 * Screenshots of the console that the landing page shows, taken with example data. The gateway serves
 * them beside the bundle, so every instance has them without asking a CDN.
 */
const SHOTS = join(ROOT, 'src', 'landing-shots');

const sri = (text) => `sha384-${createHash('sha384').update(text).digest('base64')}`;
const escapeAttr = (text) => text.replace(/[&"<>]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Builds the bundle and writes the assets module; returns the file names and their sizes. */
export async function buildConsole({ outFile = ASSETS_MODULE, log = console.log } = {}) {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: { app: 'src/app/main.tsx' },
    bundle: true,
    write: false,
    outdir: 'out',
    entryNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    // Fonts and images are files of their own, served from the same directory as the stylesheet.
    loader: { '.woff2': 'file', '.png': 'file' },
    publicPath: '/console/assets',
    format: 'esm',
    platform: 'browser',
    target: ['es2022', 'chrome111', 'firefox115', 'safari16.4'],
    minify: true,
    jsx: 'automatic',
    jsxImportSource: 'preact',
    legalComments: 'eof',
    banner: { js: BANNER, css: BANNER },
    charset: 'utf8',
    logLevel: 'warning',
  });
  const files = {};
  let script;
  let style;
  for (const output of result.outputFiles) {
    const name = basename(output.path);
    const ext = name.slice(name.lastIndexOf('.'));
    const contentType = CONTENT_TYPES[ext];
    if (!contentType) throw new Error(`Unexpected console build output: ${name}`);
    files[name] = BINARY.has(ext)
      ? { contentType, body: Buffer.from(output.contents).toString('base64'), encoding: 'base64' }
      : { contentType, body: output.text };
    if (ext === '.js') script = name;
    else if (ext === '.css') style = name;
  }
  if (!script || !style) throw new Error('The console build must emit one script and one stylesheet');
  const icon = Object.keys(files).find((name) => name.startsWith('agentkit-logo-') && name.endsWith('.png'));
  if (!icon) throw new Error('The console build must emit the AgentKit logo');
  const shots = {};
  for (const source of readdirSync(SHOTS).sort()) {
    if (!source.endsWith('.webp')) continue;
    const bytes = readFileSync(join(SHOTS, source));
    const shot = source.slice(0, -'.webp'.length);
    const name = `shot-${shot}-${createHash('sha256').update(bytes).digest('hex').slice(0, 8)}.webp`;
    files[name] = { contentType: CONTENT_TYPES['.webp'], body: bytes.toString('base64'), encoding: 'base64' };
    shots[shot] = name;
  }
  const index = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="color-scheme" content="light dark">',
    '<title>AgentKit MCP Console</title>',
    `<link rel="icon" type="image/png" href="/console/assets/${icon}">`,
    `<link rel="stylesheet" href="/console/assets/${style}" integrity="${escapeAttr(sri(files[style].body))}">`,
    `<script type="module" src="/console/assets/${script}" integrity="${escapeAttr(sri(files[script].body))}"></script>`,
    '</head>',
    '<body>',
    '<noscript>The AgentKit MCP console needs JavaScript. The REST API under /api/v1 works without it.</noscript>',
    '<div id="app"></div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  const sorted = Object.fromEntries(
    Object.keys(files)
      .sort()
      .map((name) => [name, files[name]]),
  );
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(
    outFile,
    `// Generated by packages/console/build.mjs. Do not edit.\nexport default ${JSON.stringify({ index, files: sorted, shots })};\n`,
  );
  const sizes = Object.fromEntries(
    Object.entries(sorted).map(([name, file]) => [name, Buffer.byteLength(file.body, file.encoding ?? 'utf8')]),
  );
  log(
    `console: ${Object.entries(sizes)
      .map(([name, bytes]) => `${name} ${(bytes / 1024).toFixed(1)} KiB`)
      .join(', ')}`,
  );
  return { script, style, sizes };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await buildConsole();
}
