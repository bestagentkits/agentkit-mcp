// What Node does not show: how the Workers runtime treats an encoded body, a header that is not ASCII, and a
// visitor who goes away. Runs `wrangler dev` on localhost only.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, deflateSync, gunzipSync, gzipSync, inflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appOrigin, cookie, DOMAIN, KEY } from './support/fakes.js';

const APP = fileURLToPath(new URL('../', import.meta.url));
const TEXT = 'export const answer = 42;\n'.repeat(200);

const ENCODED: Record<string, Buffer> = {
  gzip: gzipSync(TEXT),
  br: brotliCompressSync(TEXT),
  deflate: deflateSync(TEXT),
  GZIP: gzipSync(TEXT),
  BR: brotliCompressSync(TEXT),
  'x-gzip': gzipSync(TEXT),
  'gzip, br': brotliCompressSync(gzipSync(TEXT)),
};

function decode(body: Buffer, encoding: string | undefined): Buffer {
  if (!encoding) return body;
  return encoding
    .split(',')
    .reverse()
    .reduce((bytes, name) => {
      const kind = name.trim().toLowerCase();
      if (kind === 'br') return brotliDecompressSync(bytes);
      return kind === 'deflate' ? inflateSync(bytes) : gunzipSync(bytes);
    }, body);
}

const seen = { cookies: [] as string[], hanging: 0, left: 0 };

const upstream = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://upstream');
  if (url.pathname === '/hang') {
    seen.hanging++;
    response.on('close', () => seen.left++);
    return;
  }
  seen.cookies.push(Buffer.from(request.headers.cookie ?? '', 'latin1').toString('utf8'));
  const encoding = url.searchParams.get('encoding');
  const headers = { 'content-type': 'text/javascript' };
  if (!encoding) return response.writeHead(200, headers).end(TEXT);
  const body = ENCODED[encoding] ?? Buffer.alloc(0);
  response.writeHead(200, { ...headers, 'content-encoding': encoding, 'content-length': body.length }).end(body);
});

const listen = (server: Server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
const portOf = (server: Server) => (server.address() as AddressInfo).port;

let stop = async () => {};
let port = 0;
let origin = '';

beforeAll(async () => {
  await listen(upstream);
  const reserved = createServer();
  await listen(reserved);
  port = portOf(reserved);
  await new Promise((resolve) => reserved.close(resolve));
  origin = await appOrigin();

  const directory = mkdtempSync(join(tmpdir(), 'swarm-preview-'));
  // The flags that are deployed are the flags that are tested.
  const source = readFileSync(join(APP, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const deployed = JSON.parse(source) as { compatibility_date: string; compatibility_flags?: string[] };
  const config = (name: string, main: string, more: object) => {
    const path = join(directory, `${name}.json`);
    const content = {
      name,
      main: join(APP, 'test/support', main),
      compatibility_date: deployed.compatibility_date,
      compatibility_flags: deployed.compatibility_flags ?? [],
      ...more,
    };
    writeFileSync(path, JSON.stringify(content));
    return path;
  };
  const front = config('front', 'front-worker.ts', {
    vars: { PREVIEW_DOMAIN: DOMAIN, PREVIEW_LABEL_KEY: KEY },
    services: [{ binding: 'RUNTIME', service: 'gate', entrypoint: 'PreviewGate' }],
  });
  const gate = config('gate', 'gate-worker.ts', { vars: { UPSTREAM: `http://127.0.0.1:${portOf(upstream)}` } });

  // No cloud account and no usage reports, whatever the shell that runs the tests holds.
  const without = ['-u', 'CLOUDFLARE_API_TOKEN', '-u', 'CLOUDFLARE_ACCOUNT_ID', 'WRANGLER_SEND_METRICS=false', 'CI=1'];
  const wrangler = ['pnpm', 'exec', 'wrangler', 'dev', '-c', front, '-c', gate, '--ip', '127.0.0.1'];
  const args = [...without, ...wrangler, '--port', String(port), '--inspector-port', '0', '--persist-to', directory];
  const child = spawn('env', args, { cwd: APP, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (log += chunk));
  stop = async () => {
    if (child.exitCode === null && child.pid) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      process.kill(-child.pid, 'SIGTERM');
      await exited;
    }
    rmSync(directory, { recursive: true, force: true });
  };
  for (const end = Date.now() + 60_000; !(await fetch(`http://127.0.0.1:${port}`).catch(() => null))?.ok; ) {
    if (child.exitCode !== null || Date.now() > end) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}, 90_000);

afterAll(async () => {
  await stop();
  upstream.closeAllConnections();
  upstream.close();
});

/** A request of the app's own page, with the bytes of the answer as they arrive. */
function open(path: string, headers: Record<string, string> = {}) {
  const request = httpRequest({
    host: '127.0.0.1',
    port,
    path,
    agent: false,
    headers: {
      'x-test-url': `${origin}${path}`,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-dest': 'empty',
      'accept-encoding': 'gzip, br',
      cookie,
      ...headers,
    },
  });
  const answer = new Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }>(
    (resolve, reject) => {
      request.on('error', reject);
      request.on('response', (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }),
        );
      });
    },
  );
  request.end();
  return { request, answer };
}

const until = async (holds: () => boolean, ms: number) => {
  for (const end = Date.now() + ms; !holds() && Date.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe('in the Workers runtime', { timeout: 60_000 }, () => {
  it.each(Object.keys(ENCODED))('hands on an answer encoded as %s that the browser can read', async (encoding) => {
    const { status, headers, body } = await open(`/asset?encoding=${encodeURIComponent(encoding)}`).answer;
    expect(status).toBe(200);
    expect(decode(body, headers['content-encoding']).toString()).toBe(TEXT);
  });

  it('takes a cookie name that starts with a Unicode space for a stranger', async () => {
    seen.cookies = [];
    // Sent as the UTF-8 bytes of the name, one byte for each character of this string.
    const bytes = (name: string) => Buffer.from(name).toString('latin1');
    const planted = ['\u2000', '\u00a0'].map((space) => bytes(`${space}__Host-app-evil=1`)).join('; ');
    const { status } = await open('/', { cookie: `${cookie}; ${planted}; __Host-app-own=2` }).answer;
    expect(status).toBe(200);
    expect(seen.cookies).toEqual(['own=2']);
  });

  it('frees the places of visitors who went away, and tells the app', async () => {
    const waiting = Array.from({ length: 20 }, () => open('/hang', { 'x-test-leaves-after': '3000' }));
    for (const { answer } of waiting) answer.catch(() => {});
    await until(() => seen.hanging === 20, 3_000);
    expect(seen.hanging).toBe(20);
    // Past the moment they leave, and well before the time limit of 30 seconds would free their places.
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    const started = Date.now();
    expect((await open('/').answer).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5_000);
    await until(() => seen.left === 20, 5_000);
    expect(seen.left).toBe(20);
  });
});
