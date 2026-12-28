import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const FILES: Record<string, string | Buffer> = {
  'package.json': JSON.stringify(
    {
      name: 'fixture',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: { test: 'node --test' },
      dependencies: { 'fixture-dependency': '1.0.0' },
    },
    null,
    2,
  ),
  '.gitignore': 'node_modules/\n',
  'src/add.js': 'export const add = (a, b) => a - b;\n',
  'test/add.test.js': [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "import { add } from '../src/add.js';",
    "test('adds', () => assert.equal(add(2, 3), 5));",
    '',
  ].join('\n'),
  'obsolete.txt': 'remove me\n',
  'logo.bin': Buffer.from([0, 1, 2, 3, 255, 0, 10]),
  'run.sh': '#!/bin/sh\necho ran\n',
};

export interface Upstream {
  url: string;
  baseSha: string;
  /** Snapshots the sandbox Worker asked to delete. */
  deletedSnapshots: string[];
  /** Requests as they left the sandbox Worker: method, address and whether a credential was added. */
  requests: { method: string; url: string; authorized: boolean }[];
  close(): Promise<void>;
}

/** A private repository that somebody else keeps and guards. */
export interface HostedRepository {
  name: string;
  directory: string;
  allows(authorization: string | undefined): boolean;
}

/** Stands in for the repository host, the package registry and the snapshot API. */
export async function startUpstream(token: string, hosted?: HostedRepository): Promise<Upstream> {
  const root = mkdtempSync(join(tmpdir(), 'swarm-upstream-'));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();
  const work = join(root, 'work');
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(join(work, path, '..'), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'base');
  const baseSha = git(work, 'rev-parse', 'HEAD');
  // The branch moves on, so only a checkout by commit id finds the pinned base.
  writeFileSync(join(work, 'src/add.js'), 'export const add = () => 5;\n');
  git(work, 'commit', '-qam', 'later');
  for (const name of ['public', 'private']) {
    const bare = join(root, 'example', `${name}.git`);
    git(root, 'clone', '-q', '--bare', work, bare);
    git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  }

  if (hosted) {
    mkdirSync(join(root, hosted.name, '..'), { recursive: true });
    symlinkSync(hosted.directory, join(root, `${hosted.name}.git`));
  }

  const dependency = join(root, 'package');
  mkdirSync(dependency);
  writeFileSync(join(dependency, 'package.json'), JSON.stringify({ name: 'fixture-dependency', version: '1.0.0' }));
  writeFileSync(join(dependency, 'index.js'), 'module.exports = 1;\n');
  chmodSync(dependency, 0o755);
  execFileSync('tar', ['-czf', 'dependency.tgz', 'package'], { cwd: root });

  const deletedSnapshots: string[] = [];
  const requests: Upstream['requests'] = [];
  const expected = `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  const server = createServer((request, response) => {
    const { authorization } = request.headers;
    const [, host = '', ...rest] = (request.url ?? '').split('/');
    const url = new URL(`https://${host}/${rest.join('/')}`);
    const isHosted = hosted !== undefined && url.pathname.startsWith(`/${hosted.name}.git/`);
    const authorized = isHosted ? hosted.allows(authorization) : authorization === expected;
    requests.push({ method: request.method ?? '', url: url.href, authorized });
    if (host === 'github.com') {
      if ((isHosted || url.pathname.startsWith('/example/private.git/')) && !authorized) {
        response.writeHead(401, { 'www-authenticate': 'Basic realm="fixture"' }).end();
      } else gitBackend(root, url, request, response);
    } else if (host === 'registry.npmjs.org' && url.pathname === '/fixture-dependency') {
      const dist = { tarball: 'https://registry.npmjs.org/fixture-dependency/-/fixture-dependency-1.0.0.tgz' };
      const versions = { '1.0.0': { name: 'fixture-dependency', version: '1.0.0', dist } };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ name: 'fixture-dependency', 'dist-tags': { latest: '1.0.0' }, versions }));
    } else if (host === 'registry.npmjs.org' && url.pathname.endsWith('.tgz')) {
      response.end(readFileSync(join(root, 'dependency.tgz')));
    } else if (host === 'api.cloudflare.com' && request.method === 'DELETE') {
      const id = url.pathname.split('/').at(-1) ?? '';
      response.writeHead(deletedSnapshots.includes(id) ? 404 : 202).end();
      if (!deletedSnapshots.includes(id)) deletedSnapshots.push(id);
    } else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    baseSha,
    deletedSnapshots,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function gitBackend(root: string, url: URL, request: IncomingMessage, response: ServerResponse): void {
  const child = spawn('git', ['http-backend'], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: String(request.headers['content-encoding'] ?? ''),
      GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  request.pipe(child.stdin);
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.on('close', () => {
    const output = Buffer.concat(chunks);
    const split = output.indexOf('\r\n\r\n');
    let status = 200;
    for (const line of output.subarray(0, split).toString().split('\r\n')) {
      const [name = '', value = ''] = line.split(': ');
      if (name === 'Status') status = Number.parseInt(value, 10);
      else response.setHeader(name, value);
    }
    response.writeHead(status).end(output.subarray(split + 4));
  });
}
