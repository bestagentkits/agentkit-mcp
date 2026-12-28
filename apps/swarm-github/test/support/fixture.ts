import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterEach } from 'vitest';
import { GitHubDelivery } from '../../src/delivery.js';
import { GitHub } from '../../src/github.js';
import type { DeliverRequest, MayPublish, UpdateRequest } from '../../src/protocol.js';
import { APP_ID, FakeGitHub, INSTALLATION, REPOSITORY_ID, write } from './fake-github.js';

/** The two formats a person may paste: PKCS#1 is what GitHub offers for download. */
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const PKCS1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
export const PKCS8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

export const BRANCH = 'agentkit/swr_0123456789abcdef-fix';
const FILES = {
  'README.md': '# Shop\n',
  'src/total.ts': 'export const total = (a, b) => a + a;\n',
  'src/old.ts': 'export {};\n',
  'src/a b/é.txt': 'one\ntwo\nthree',
  'bin/run.sh': '#!/bin/sh\n',
  'logo.bin': randomBytes(3000),
  '.github/dependabot.yml': 'version: 2\n',
};

const open: FakeGitHub[] = [];
afterEach(() => {
  for (const github of open.splice(0)) github.close();
});

export function start(files: Record<string, string | Buffer> = {}) {
  const github = new FakeGitHub(PKCS1, { ...FILES, ...files });
  open.push(github);
  /** Like a new isolate: nothing is remembered from an earlier call. */
  const delivery = () => {
    const made = new GitHubDelivery(new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send));
    return {
      readPinned: made.readPinned.bind(made),
      resolve: made.resolve.bind(made),
      reconcile: made.reconcile.bind(made),
      inspect: made.inspect.bind(made),
      deliver: (request: DeliverRequest, mayPublish: MayPublish = () => true) => made.deliver(request, mayPublish),
      update: (request: UpdateRequest, mayPublish: MayPublish = () => true) => made.update(request, mayPublish),
    };
  };
  const request = (files: Record<string, string | Buffer> = {}, edit: (work: string) => void = () => {}) => {
    const change = github.change((work) => {
      write(work, files);
      edit(work);
    });
    return { ...base(github), patch: change.patch, patchSha256: change.sha256, tree: change.tree };
  };
  return { github, delivery, request };
}

function base(github: FakeGitHub): Omit<DeliverRequest, 'patch' | 'patchSha256'> {
  return {
    installationId: INSTALLATION,
    target: {
      provider: 'github',
      repositoryId: REPOSITORY_ID,
      repository: github.name,
      issue: 12,
      baseBranch: 'main',
      baseSha: github.baseSha,
    },
    userId: 501,
    runId: 'swr_0123456789abcdef',
    assignmentId: 'fix',
    title: 'Add both numbers',
    summary: 'The total added the first number twice.',
    evidence: ['npm test: passed'],
    gaps: ['Not tried in a browser'],
    costMicros: 12_300,
  };
}

/** A patch written by hand, as a container that does not run the real Git could save it. */
export function forged(github: FakeGitHub, patch: string): DeliverRequest {
  const bytes = new Uint8Array(Buffer.from(patch));
  return { ...base(github), patch: bytes, patchSha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Splits the expected tree, which only the test knows, from the request. */
export function deliverable({ tree: _, ...request }: DeliverRequest & { tree: string }): DeliverRequest {
  return request;
}

export function identity({ installationId, target, runId, assignmentId, patchSha256 }: DeliverRequest) {
  return { installationId, target, runId, assignmentId, patchSha256 };
}
