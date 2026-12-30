// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
// Run with `node scripts/ssh-conformance.mjs`. The default profiles use only loopback services.
// Node uses its real HTTP transport, Worker uses local SQLite and an in-memory R2 fixture.
// The core profile opts in to audit payload capture and a 100% trace sample for redaction checks.
// A signed synthetic runner provides repeatable dispatch, disconnection and cancellation outcomes.
// To include a real SSH connection to a disposable Docker fixture, run in apps/ssh-runner:
// bash testdata/integration.sh --with node ../../scripts/ssh-conformance.mjs
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Bundle the same TypeScript entrypoints that the adapters use. Generated files live
// entirely in the fixture directory, outside the source tree.
async function loadAdapters() {
  const dir = mkdtempSync(join(tmpdir(), 'agentkit-ssh-test-'));
  try {
    const outfile = join(dir, 'fixtures.mjs');
    await build({
      stdin: {
        contents: `
 export {createGatewayApp,createR2ArtifactStorage,sqlAuditSink,parseConfig,DEFAULT_MODULES,createStaticSkillProvider,builtinSkillFiles,createGatewayModule} from './packages/core/src/index.ts';
 export {default as worker} from './apps/worker/src/index.ts';
 export {openNodeSqlite} from './packages/core/src/store/node-sqlite.ts';
 export {startTestIssuer} from './test/conformance/test-issuer.ts';
 export {startNodeServer} from './apps/node/src/server.ts';
 `,
        resolveDir: resolve(import.meta.dirname, '..'),
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      loader: { '.wasm': 'binary' },
      banner: { js: "import {createRequire} from 'node:module';const require = createRequire(import.meta.url);" },
      outfile,
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const {
  createGatewayApp,
  createR2ArtifactStorage,
  sqlAuditSink,
  parseConfig,
  DEFAULT_MODULES,
  createStaticSkillProvider,
  builtinSkillFiles,
  createGatewayModule,
  worker,
  openNodeSqlite,
  startTestIssuer,
  startNodeServer,
} = await loadAdapters();

for (const profile of ['node', 'worker', 'capture']) {
  console.log('[SSH] Testing', profile);
  await exercise(profile);
}

async function exercise(profile) {
  const tmp = mkdtempSync(join(tmpdir(), 'agentkit-ssh-test-'));
  const issuer = await startTestIssuer();
  const resource = 'http://127.0.0.1:8787/mcp';
  const env = {
    MCP_RESOURCE_URL: resource,
    OAUTH_ISSUER: issuer.issuer,
    OAUTH_JWKS_URL: issuer.jwksUrl,
    DEPLOY_ENV: 'conformance',
    AUTH_MODE: 'required',
    MODULES: 'gateway,ssh',
    CONSOLE_ENABLED: 'true',
    CONSOLE_OAUTH_CLIENT_ID: 'qa-console',
    DATABASE_PATH: join(tmp, 'fixture.sqlite'),
    ARTIFACTS_DIR: join(tmp, 'files'),
    ARTIFACTS_ENABLED: 'true',
    OBSERVABILITY_ENABLED: 'true',
    AGENTKIT_MCP_HOST: '127.0.0.1',
    PORT: '0',
    DATA_ENCRYPTION_KEYS: JSON.stringify({ local: randomBytes(32).toString('base64') }),
  };
  const scopes = 'ssh:discover ssh:run ssh:files:read ssh:files:write ssh:files:export skills:read';
  const mg = 'ssh:manage ssh:approve mcp:manage observability:read';
  const access = (scope = scopes, client_id = 'qa-chat', sub = 'qa-owner', grant_id = 'qa-grant') =>
    issuer.sign({ scope, client_id, sub, grant_id }, resource);
  let server;
  let send = fetch;
  let interruptStore = false;
  // Keep the SQLite handle alive until both adapters have finished recording their traces.
  const pendingWork = [];
  const trackWork = (work) => pendingWork.push(work);
  const drain = async () => {
    while (pendingWork.length) await Promise.all(pendingWork.splice(0));
  };
  async function mockWorker() {
    const db = openNodeSqlite(env.DATABASE_PATH);
    const objects = new Map();
    const bucket = {
      async put(k, b) {
        if (interruptStore) {
          interruptStore = false;
          throw new Error('Temporary storage failure in the test fixture');
        }
        objects.set(k, new Uint8Array(b));
      },
      async get(k) {
        const b = objects.get(k);
        return b ? { size: b.length, arrayBuffer: async () => b.buffer, body: new Response(b).body } : null;
      },
      async delete(ks) {
        for (const k of [].concat(ks)) objects.delete(k);
      },
    };
    const bindings = { ...env, DB: db, ARTIFACTS: bucket };
    if (profile === 'capture') {
      const config = parseConfig(env, { version: 'test' });
      const skills = await createStaticSkillProvider(builtinSkillFiles(config));
      const modules = DEFAULT_MODULES.map((m) =>
        m.id === 'gateway' ? createGatewayModule({ recordAuditPayloads: true }) : m,
      );
      const app = createGatewayApp({
        config,
        skills,
        db,
        modules,
        audit: sqlAuditSink(db),
        trackWork,
        traceStore: { successSampleRatio: 1 },
        artifactStorage: createR2ArtifactStorage(bucket),
      });
      send = (url, init) => app.fetch(new Request(url, init));
      console.log('[SSH] Core recordAuditPayloads:true, successSampleRatio:1');
    } else send = (url, init) => worker.fetch(new Request(url, init), bindings, { waitUntil: trackWork });
    return { url: resource, close: async () => db.close() };
  }
  const step = (name) => console.log('[SSH]', name);
  let passed = 0;
  const check = (condition, msg) => {
    if (!condition) throw Error(msg);
    passed++;
  };
  const classify = (obj) => obj?.code ?? obj?.error?.code ?? obj?.status ?? Object.keys(obj ?? {}).join(',');
  const api = async (token, path, body) => {
    const res = await send(new URL(`/api/v1/${path}`, server.url), {
      method: body ? 'POST' : 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const manage = async (token, path, body) => {
    const out = await api(token, `ssh${path}`, body);
    check(out.status >= 200 && out.status < 300, `management ${path} ${out.status} ${classify(out.data)}`);
    return out.data;
  };
  async function rpc(token, method, params = {}, modern = false) {
    const h = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    };
    if (modern) {
      h['mcp-protocol-version'] = '2026-07-28';
      h['mcp-method'] = method;
      params = {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      };
    }
    const res = await send(new URL('/mcp', server.url), {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const txt = await res.text();
    const answer = txt.startsWith('{')
      ? JSON.parse(txt)
      : JSON.parse(
          txt
            .split('\n')
            .find((l) => l.startsWith('data: '))
            ?.slice(6) ?? '{}',
        );
    const r = answer?.result;
    check(res.status < 500, `unexpected MCP server error ${res.status}`);
    if (!r || r.isError) {
      let err = answer?.error;
      if (r?.content?.[0]?.text) {
        try {
          err = JSON.parse(r.content[0].text)?.error;
        } catch {
          /* A non-JSON tool error is still a refusal. */
        }
      }
      return { refused: true, code: err?.code ?? res.status };
    }
    return r.structuredContent ?? r;
  }
  const call = (token, name, args = {}) => rpc(token, 'tools/call', { name, arguments: args });
  const runnerPair = generateKeyPairSync('ed25519');
  const runnerKey = runnerPair.publicKey.export({ format: 'jwk' }).x;
  async function runner(op, body, expectGood = true) {
    const stamp = Math.floor(Date.now() / 1000),
      nonce = randomBytes(24).toString('base64url');
    const raw = JSON.stringify(body);
    const proof = sign(
      null,
      Buffer.from(['ak-ssh-v1', op, stamp, nonce, raw].join('\n')),
      runnerPair.privateKey,
    ).toString('base64url');
    const res = await send(new URL(`/api/v1/ssh/runner/${op}`, server.url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-SSH-Key': runnerKey,
        'X-SSH-Time': String(stamp),
        'X-SSH-Nonce': nonce,
        'X-SSH-Signature': proof,
      },
      body: raw,
    });
    const data = await res.json().catch(() => ({}));
    if (expectGood) check(res.ok, `runner ${op} ${res.status} ${classify(data)}`);
    else check(!res.ok, `runner ${op} unexpectedly accepted`);
    return data;
  }
  const target = {
    targetId: 'qa-linux',
    alias: 'QA Linux',
    environment: 'staging',
    os: 'linux',
    hostKey: `SHA256:${randomBytes(32).toString('base64').replace(/=+$/, '')}`,
    roots: [
      { rootId: 'logs', read: true, write: true, export: true },
      { rootId: 'project', backend: 'managed', read: true, write: true, export: false, replace: true },
      { rootId: 'restricted', backend: 'managed', read: true, write: true, export: false, replace: true },
    ],
    taskDigests: { 'task.check': randomBytes(32).toString('hex'), 'task.private': randomBytes(32).toString('hex') },
    actions: [
      { actionId: 'task.check' },
      { actionId: 'task.private' },
      { actionId: 'system.summary' },
      { actionId: 'service.status', services: ['checkout', 'inventory'] },
      { actionId: 'service.restart', services: ['checkout', 'inventory'] },
    ],
  };
  const targetId = target.targetId;
  const action = {
    targetId,
    actionId: 'service.restart',
    params: { serviceId: 'checkout' },
    idempotencyKey: 'qa-restart-intent-1234',
  };
  const manifest = {
    targetId,
    clientId: 'qa-chat',
    read: ['logs', 'project', 'restricted'],
    write: ['logs', 'project', 'restricted'],
    replace: ['project'],
    export: ['logs'],
    actions: ['service.status', 'service.restart', 'system.summary', 'task.check'],
    services: ['checkout'],
    expiresAt: Date.now() + 3600000,
  };
  const marker = `qa-secretlike-marker-${randomBytes(9).toString('hex')}`;
  try {
    server = ['worker', 'capture'].includes(profile)
      ? await mockWorker()
      : await startNodeServer(env, { warn: () => {} });
    const admin = await access(mg, 'qa-console');
    const owner = await access();
    const stranger = await access(scopes, 'qa-guest');
    const other = await access(scopes, 'qa-chat', 'qa-other');
    const anotherGrant = await access(scopes, 'qa-chat', 'qa-owner', 'qa-new-grant');
    const unprivileged = await access('skills:read');
    step('unauthenticated management and missing client privilege');
    check((await api('', 'ssh')).status === 401, 'anonymous access');
    check((await api(owner, 'ssh/pair', {})).status >= 400, 'user can authorize pairing');
    check(
      (await api(await access(mg, 'qa-chat'), 'ssh/pair', {})).status >= 400,
      'untrusted client authorizes pairing',
    );
    const names = (await rpc(owner, 'tools/list'))?.tools?.map((t) => t.name).filter((n) => n.startsWith('ssh_'));
    check(names?.length === 9, `expected 9 SSH tools, got ${String(names?.length)}`);
    check((await call(unprivileged, 'ssh_list_targets')).refused, 'unexpected SSH authority');
    if (process.env.SSH_RUNNER_BIN && profile === 'node') {
      step('Go runner, OpenSSH and helper on a disposable Linux fixture');
      const { SSH_FIXTURE: address, SSH_FIXTURE_PIN: hostKey, SSH_FIXTURE_KEY: identityFile } = process.env;
      check(address && hostKey && identityFile, 'start the Docker fixture with testdata/integration.sh --with');
      const goFile = join(tmp, 'runner.json');
      const t = {
        ...target,
        taskDigests: undefined,
        targetId: 'go-check',
        os: 'Linux',
        roots: [],
        actions: [{ actionId: 'system.summary' }],
        address,
        hostKey,
        helper: { user: 'operations', identityFile },
      };
      writeFileSync(goFile, JSON.stringify({ gateway: new URL(server.url).origin, targets: [t] }), { mode: 0o600 });
      const goCode = (await manage(admin, '/pair', {})).code;
      const cmd = (op) =>
        spawn(process.env.SSH_RUNNER_BIN, [op, goFile], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 45000 });
      const pair = cmd('pair');
      let received = '';
      pair.stdout.on('data', (s) => {
        received += s;
      });
      pair.stdin.end(`${goCode}\n`);
      check((await once(pair, 'close'))[0] === 0, 'Go pairing refused');
      const go = (await manage(admin, '')).runners.find((r) => r.targets[0].targetId === 'go-check');
      check(go?.key && received.trim().endsWith(go.key), 'Go registration mismatch');
      await manage(admin, '/runners', { runnerId: go.runnerId, action: 'activate' });
      await manage(admin, '/grants', {
        ...manifest,
        targetId: t.targetId,
        actions: ['system.summary'],
        services: [],
        read: [],
        write: [],
        export: [],
      });
      const summary = await call(owner, 'ssh_run_action', { targetId: t.targetId, actionId: 'system.summary' });
      check(summary.status === 'queued', 'read-only summary was not queued');
      const run = cmd('run');
      try {
        let observed = summary;
        for (let i = 0; i < 30 && ['queued', 'dispatched'].includes(observed.status); i++) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          observed = await call(owner, 'ssh_get_job', { jobId: summary.jobId });
        }
        check(observed.status === 'succeeded' && observed.result?.os === 'linux', 'OpenSSH summary failed');
        check(observed.result.cpus > 0 && observed.verification?.verified === true, 'unverified helper output');
      } finally {
        if (run.exitCode === null && run.signalCode === null) {
          const stopped = once(run, 'exit');
          run.kill('SIGTERM');
          await stopped;
        }
      }
      await manage(admin, '/runners', { runnerId: go.runnerId, action: 'revoke' });
    }
    step('pair, activate, grant and discover');
    const code = (await manage(admin, '/pair', {})).code;
    await runner('pair', { code, targets: [target] });
    const r = (await manage(admin, '')).runners[0];
    check(r.status === 'pending', 'pairing auto-activated');
    await manage(admin, '/runners', { runnerId: r.runnerId, action: 'activate' });
    await manage(admin, '/grants', manifest);
    const grant = (await manage(admin, '')).grants[0];
    const available = await call(owner, 'ssh_list_targets');
    const resolved = await call(owner, 'ssh_get_target', { targetId });
    check(resolved.target?.alias === target.alias, 'target resolution failed');
    check(!JSON.stringify(resolved).includes('inventory'), 'ungranted service advertised');
    check(
      (await call(owner, 'ssh_run_action', { ...action, params: { serviceId: 'inventory' } })).refused,
      'ungranted service invoked',
    );
    check(
      JSON.stringify(available).includes(target.alias),
      `discovery missing authorized alias ${classify(available)}`,
    );
    check(
      !JSON.stringify(await call(stranger, 'ssh_list_targets')).includes(target.alias),
      'alias disclosed to another client',
    );
    check(
      !JSON.stringify(await call(other, 'ssh_list_targets')).includes(target.alias),
      'alias disclosed to another owner',
    );
    check(
      (await call(owner, 'ssh_run_action', { ...action, params: { serviceId: 'unregistered' } })).refused,
      'invalid service',
    );
    step('administrator tasks are pinned and require a decision');
    check(!JSON.stringify(resolved).includes('task.private'), 'undisclosed task advertised');
    const task = { targetId, actionId: 'task.check', idempotencyKey: randomBytes(16).toString('hex') };
    for (const bad of [
      { actionId: 'task.private' },
      { params: { serviceId: 'checkout' } },
      { taskDigest: target.taskDigests['task.check'] },
      { idempotencyKey: undefined },
    ])
      check((await call(owner, 'ssh_run_action', { ...task, ...bad })).refused, 'invalid task accepted');
    const taskJob = await call(owner, 'ssh_run_action', task);
    check(
      taskJob.status === 'pending_approval' && !(await runner('poll', {})).jobId,
      'task dispatched without approval',
    );
    await manage(admin, '/decide', { jobId: taskJob.jobId, decision: 'approve' });
    const taskOffer = await runner('poll', {});
    check(
      (await runner('confirm', taskOffer)).args.taskDigest === target.taskDigests['task.check'],
      'task version changed',
    );
    await runner('result', {
      ...taskOffer,
      status: 'succeeded',
      result: { before: 'running', after: 'running', verified: true },
    });
    check(
      (await call(owner, 'ssh_get_job', { jobId: taskJob.jobId })).status === 'outcome_unknown',
      'task accepted service receipt',
    );
    step('restart held in automatic mode, exact repeat and conflicting reuse');
    // The generic permission preset must never remove SSH-specific approvals.
    const auto = await send(new URL('/api/v1/permissions', server.url), {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` },
      body: JSON.stringify({ mode: 'allow_all' }),
    });
    check(
      auto.ok && (await api(admin, 'permissions')).data.mode === 'allow_all',
      `automatic mode was not set ${auto.status}`,
    );
    const first = await call(owner, 'ssh_run_action', action);
    check(first.jobId && first.status === 'pending_approval', `write not held ${classify(first)}`);
    const jobId = first.jobId;
    check((await call(owner, 'ssh_run_action', action)).jobId === jobId, 'idempotency failed');
    check(
      (await call(owner, 'ssh_run_action', { ...action, actionId: 'service.status' })).refused,
      'idempotency conflict',
    );
    check((await call(anotherGrant, 'ssh_get_job', { jobId })).refused, 'result available to another OAuth grant');
    check((await call(other, 'ssh_get_job', { jobId })).refused, 'result available to other tenant');
    check((await api(owner, 'ssh/decide', { jobId, decision: 'approve' })).status >= 400, 'tool user self-approved');
    const decide = () => api(admin, 'ssh/decide', { jobId, decision: 'approve' });
    const decisions = await Promise.all([decide(), decide()]);
    check(
      decisions.filter((x) => x.status === 200).length === 1,
      `duplicate decision count ${decisions.map((x) => x.status).join(',')}`,
    );
    step('claim, confirm, transport acknowledgement');
    const claim = await runner('poll', {});
    check(claim.jobId === jobId, 'job missing from queue');
    const c = { jobId, digest: claim.digest };
    const job = await runner('confirm', c);
    check(job.jobId === jobId && job.targetId === targetId, 'confirmed wrong target');
    await runner('confirm', c, false);
    await runner('result', { ...c, status: 'outcome_unknown', code: 'outcome_unknown' });
    check((await call(owner, 'ssh_run_action', action)).jobId === jobId, 'interrupted change repeated');
    step('cancel queued work and verify dispatched cancellation');
    const fileArgs = { targetId, rootId: 'logs', path: 'qa-file.txt' };
    const listing = await call(owner, 'ssh_list_files', { ...fileArgs, path: '.' });
    check(listing?.status === 'queued', 'directory listing not queued');
    check((await call(owner, 'ssh_cancel_job', { jobId: listing.jobId })).status === 'cancelled', 'listing cancel');
    check(!(await runner('poll', {})).jobId, 'cancelled listing returned');
    const change = await call(owner, 'ssh_run_action', { ...action, idempotencyKey: randomBytes(16).toString('hex') });
    await manage(admin, '/decide', { jobId: change.jobId, decision: 'approve' });
    const cc = await runner('poll', {});
    await runner('confirm', cc);
    check((await call(owner, 'ssh_cancel_job', { jobId: cc.jobId })).status === 'cancel_requested', 'cancel in-flight');
    check((await runner('heartbeat', cc)).cancel === true, 'no cancellation flag');
    await runner('result', { ...cc, status: 'cancelled' });
    const afterCancel = await call(owner, 'ssh_get_job', { jobId: cc.jobId });
    check(afterCancel.status === 'outcome_unknown' && afterCancel.retryable === false, 'cancel certainty');
    step('read a text excerpt and keep remote content out of the console and diagnostics');
    const excerpt = await call(owner, 'ssh_read_file', fileArgs);
    const snippet = await runner('poll', {});
    check(excerpt.jobId === snippet.jobId, 'wrong excerpt queued');
    await runner('confirm', snippet);
    await runner('result', { ...snippet, status: 'succeeded', result: { text: marker, verified: true } });
    const page = await call(owner, 'ssh_get_job', { jobId: snippet.jobId });
    check(page.result?.text === marker, 'authorized excerpt missing');
    check(!JSON.stringify(await manage(admin, '')).includes(marker), 'raw excerpt exposed in console receipt');
    check(
      (await call(anotherGrant, 'ssh_get_job', { jobId: snippet.jobId })).refused,
      'excerpt exposed to a new grant',
    );
    step('authenticated stage, upload preview and export');
    const fixture = Buffer.from(`bounded file, ${marker}\n`);
    const sha = createHash('sha256').update(fixture).digest('hex');
    const fileUrl = new URL('/api/v1/ssh/files', server.url);
    const stage = (token, body) =>
      send(fileUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'x-ssh-target': targetId,
        },
        body,
      });
    const fetchFile = (token, id) =>
      send(new URL(`${fileUrl.pathname}/${id}`, server.url), { headers: { authorization: `Bearer ${token}` } });
    check(!(await stage(stranger, fixture)).ok, 'stage by unrelated client');
    check(!(await stage(owner, Buffer.from('<html>fixture</html>'))).ok, 'active content accepted');
    const staged = await stage(owner, fixture);
    check(staged.ok, `stage ${staged.status}`);
    const item = await staged.json();
    check(item.sha256 === sha && item.size === fixture.length, 'wrong artifact digest');
    const upload = { ...fileArgs, artifactId: item.artifactId, idempotencyKey: 'qa-file-intent-1234' };
    check((await call(anotherGrant, 'ssh_upload_file', upload)).refused, 'upload from another OAuth grant');
    const preview = await call(owner, 'ssh_upload_file', { ...upload, dryRun: true });
    check(preview.status === 'preview' && preview.approvalRequired, 'missing upload preview');
    const uploadJob = await call(owner, 'ssh_upload_file', upload);
    check(uploadJob?.status === 'pending_approval', 'upload not held');
    const pending = (await manage(admin, '')).jobs.find((job) => job.jobId === uploadJob.jobId);
    check(pending?.plan?.sourceDigest === sha && pending?.plan?.args?.path === fileArgs.path, 'incomplete upload plan');
    check(!(await runner('poll', {})).jobId, 'unapproved upload queued');
    await manage(admin, '/decide', { jobId: uploadJob.jobId, decision: 'approve' });
    const uc = await runner('poll', {});
    const uj = await runner('confirm', uc);
    check(uj.source?.sha256 === sha && uj.source.data === fixture.toString('base64'), 'staging bytes');
    await runner('result', {
      ...uc,
      status: 'succeeded',
      result: { verified: true, before: 'absent', after: 'created', sha256: sha },
    });
    const u = await call(owner, 'ssh_get_job', { jobId: uc.jobId });
    check(u?.status === 'succeeded' && u.verification?.verified === true, 'upload receipt');
    step('conditional replacement requires the managed root, read and write scopes, ACL and an exact version');
    const replace = {
      ...upload,
      rootId: 'project',
      mode: 'replace',
      expectedVersion: randomBytes(32).toString('hex'),
      idempotencyKey: randomBytes(16).toString('hex'),
    };
    for (const bad of [
      { rootId: 'logs' },
      { rootId: 'restricted' },
      { expectedVersion: undefined },
      { mode: 'create' },
    ])
      check((await call(owner, 'ssh_upload_file', { ...replace, ...bad })).refused, 'unsafe replacement accepted');
    check(
      (await call(await access('ssh:files:write'), 'ssh_upload_file', replace)).refused,
      'replacement without read scope',
    );
    const replacement = await call(owner, 'ssh_upload_file', replace);
    check(replacement.status === 'pending_approval', 'unguarded replace');
    await manage(admin, '/decide', { jobId: replacement.jobId, decision: 'approve' });
    const replaceClaim = await runner('poll', {});
    check((await runner('confirm', replaceClaim)).args.expectedVersion === replace.expectedVersion, 'version lost');
    await runner('result', {
      ...replaceClaim,
      status: 'succeeded',
      result: { verified: true, before: 'absent', after: 'created', sha256: sha },
    });
    check(
      (await call(owner, 'ssh_get_job', { jobId: replacement.jobId })).status === 'outcome_unknown',
      'replacement accepted creation receipt',
    );
    const dl = await call(owner, 'ssh_download_file', fileArgs);
    check(dl?.status === 'pending_approval', 'export not held');
    await manage(admin, '/decide', { jobId: dl.jobId, decision: 'approve' });
    const dc = await runner('poll', {});
    const dj = await runner('confirm', dc);
    check(dj.tool === 'ssh_download_file', 'wrong export dispatch');
    let reservation;
    if (profile === 'capture') {
      step('retry a download receipt after storage fails, keeping the original reservation');
      interruptStore = true;
      await runner('result', { ...dc, status: 'succeeded', file: uj.source }, false);
      check(!interruptStore, 'the transfer did not reach the object store');
      const records = new DatabaseSync(env.DATABASE_PATH, { readOnly: true });
      try {
        reservation = records.prepare('SELECT id, expires FROM ssh_files WHERE job_id=?').get(dc.jobId);
      } finally {
        records.close();
      }
      check(reservation?.id, 'missing recovery record');
      check(!(await fetchFile(owner, reservation.id)).ok, 'incomplete artifact released');
      check(!(await runner('poll', {})).jobId, 'failed receipt requeued the operation');
    }
    await runner('result', { ...dc, status: 'succeeded', file: uj.source });
    const d = await call(owner, 'ssh_get_job', { jobId: dc.jobId });
    const exportId = d.result?.artifactId;
    check(exportId && d.result.sha256 === sha, 'export artifact');
    if (reservation) {
      check(exportId === reservation.id && d.result.expiresAt === reservation.expires, 'reservation changed on retry');
    }
    check(!(await fetchFile(anotherGrant, exportId)).ok, 'export to new OAuth grant');
    check(!(await fetchFile(other, exportId)).ok, 'export to unrelated tenant');
    check(!(await fetchFile(await access('ssh:files:read'), exportId)).ok, 'export with read only');
    const dlres = await fetchFile(owner, exportId);
    check(dlres.ok && Buffer.from(await dlres.arrayBuffer()).equals(fixture), 'authorized export mismatch');
    step('transaction stops on audit failure');
    const writable = new DatabaseSync(env.DATABASE_PATH);
    const countJobs = () => writable.prepare('SELECT COUNT(*) AS n FROM ssh_jobs').get().n;
    const before = countJobs();
    writable.exec(
      "CREATE TRIGGER qa_fail BEFORE INSERT ON audit_events WHEN NEW.action = 'ssh.job.request' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
    );
    const unavailable = await call(owner, 'ssh_read_file', fileArgs);
    check(unavailable.refused && countJobs() === before, 'job queued on audit failure');
    writable.exec('DROP TRIGGER qa_fail');
    writable.close();
    step('stale approvals, lost dispatch response and owner recovery');
    const stale = await call(owner, 'ssh_run_action', { ...action, idempotencyKey: 'qa-stale-check-1234' });
    // Advance only fixture deadlines, keeping authorization and all process clocks realistic.
    const fault = new DatabaseSync(env.DATABASE_PATH);
    const old = (jobId) => fault.prepare('UPDATE ssh_jobs SET deadline=? WHERE id=?').run(Date.now() - 1, jobId);
    old(stale.jobId);
    check(
      (await api(admin, 'ssh/decide', { jobId: stale.jobId, decision: 'approve' })).status >= 400,
      'stale approval',
    );
    const expired = await call(owner, 'ssh_get_job', { jobId: stale.jobId });
    check(expired.status === 'expired', 'stale state mismatch');
    const newAction = { ...action, idempotencyKey: 'qa-connection-loss-1234' };
    const lost = await call(owner, 'ssh_run_action', newAction);
    await manage(admin, '/decide', { jobId: lost.jobId, decision: 'approve' });
    const delivery = await runner('poll', {});
    await runner('confirm', delivery);
    old(lost.jobId);
    const recovery = await call(owner, 'ssh_get_job', { jobId: lost.jobId });
    check(recovery.status === 'outcome_unknown' && recovery.retryable === false, 'lost response treated as definitive');
    check((await call(owner, 'ssh_run_action', newAction)).jobId === lost.jobId, 'lost response reran action');
    const settled = await runner('poll', {});
    check(!settled.jobId, 'lost job redispatched');
    const health = await call(owner, 'ssh_run_action', {
      ...action,
      actionId: 'service.status',
      idempotencyKey: 'qa-observe-state-1234',
    });
    check(health.status === 'queued', 'status check unavailable');
    const hc = await runner('poll', {});
    await runner('confirm', hc);
    await runner('result', { ...hc, status: 'succeeded', result: { after: 'running', verified: true } });
    check(
      (await call(owner, 'ssh_get_job', { jobId: lost.jobId })).status === 'outcome_unknown',
      'status probe overruled uncertainty',
    );
    const snap = await manage(admin, '');
    check(snap.jobs.find((j) => j.jobId === lost.jobId)?.status === 'outcome_unknown', 'owner uncertainty evidence');
    fault.close();
    step('revoke access before confirmation');
    const read = await call(owner, 'ssh_read_file', { targetId, rootId: 'logs', path: `${marker}.txt` });
    check(read.jobId, `read unavailable ${classify(read)}`);
    const claimed = await runner('poll', {});
    check(claimed.jobId === read.jobId, 'unexpected job ID');
    await manage(admin, '/revoke', { grantId: grant.grantId });
    check(!(await fetchFile(owner, exportId)).ok, 'download after revocation');
    await runner('confirm', { jobId: claimed.jobId, digest: claimed.digest }, false);
    check((await call(owner, 'ssh_get_job', { jobId: read.jobId })).refused, 'revoked grant can read');
    step('owner stop prevents pending work');
    await manage(admin, '/grants', manifest);
    const stopInFlight = await call(owner, 'ssh_run_action', { ...action, idempotencyKey: 'qa-stop-flight-1234' });
    await manage(admin, '/decide', { jobId: stopInFlight.jobId, decision: 'approve' });
    const sc = await runner('poll', {});
    await runner('confirm', sc);
    const toStop = await call(owner, 'ssh_run_action', { ...action, idempotencyKey: 'qa-stop-job-1234' });
    check(toStop.jobId, 'stop fixture');
    check((await api(admin, 'permissions/stop', {})).status === 200, 'stop route unavailable');
    check(
      (await api(admin, 'ssh/decide', { jobId: toStop.jobId, decision: 'approve' })).status >= 400,
      'approval succeeded after stop',
    );
    check(
      (await call(owner, 'ssh_run_action', { ...action, idempotencyKey: 'qa-after-stop-1234' })).refused,
      'new job after stop',
    );
    check((await runner('heartbeat', sc)).cancel, 'owner stop did not cancel dispatch');
    check((await api(admin, 'permissions/resume', {})).status === 200, 'resume unavailable');
    const resumed = await call(owner, 'ssh_get_job', { jobId: stopInFlight.jobId });
    check(resumed.status === 'outcome_unknown' && resumed.retryable === false, 'stop certainty failure');
    check(
      (await call(owner, 'ssh_get_job', { jobId: toStop.jobId })).status === 'cancelled',
      'stop did not cancel pending',
    );
    check(!(await runner('poll', {})).jobId, 'stopped job returned after resume');
    step('audit/trace synthetic marker checks');
    await drain();
    const db = new DatabaseSync(env.DATABASE_PATH, { readOnly: true });
    for (const table of ['ssh_jobs', 'audit_events', 'audit_payloads', 'trace_summaries'])
      check(
        !JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()).includes(marker),
        `marker escaped into ${table}`,
      );
    // Every adapter must retain audit events, even where fast traces are sampled out.
    const durable = db
      .prepare("SELECT COUNT(*) n FROM audit_events WHERE target=? AND json_extract(detail,'$.traceId')=?")
      .get(first.jobId, first.traceId);
    check(durable.n >= 3, 'durable trace correlation missing');
    if (profile === 'capture') {
      const traces = db
        .prepare(
          "SELECT COUNT(*) n FROM audit_events a JOIN trace_summaries t ON t.trace_id=json_extract(a.detail,'$.traceId') WHERE a.action LIKE 'ssh.%'",
        )
        .get();
      check(traces.n >= 1, 'audit trace not found by correlation id');
    }
    const approved = db
      .prepare(
        "SELECT COUNT(*) n FROM audit_events WHERE target=? AND action='ssh.approval.approve' AND outcome='success'",
      )
      .get(first.jobId);
    check(approved.n === 1, `incorrect approval audit evidence count ${approved.n}`);

    if (profile === 'capture') {
      const active = db
        .prepare("SELECT COUNT(*) n FROM trace_summaries WHERE trace_id=? AND spans LIKE '%ssh.authorize%'")
        .get(first.traceId);
      check(active.n >= 1, 'captured trace unavailable');
    }
    db.close();
    step('native and compatibility skills');
    for (const text of [await rpc(owner, 'skills/list', {}, true), await call(owner, 'skills_list_available')])
      check(
        ['ssh-operations', 'ssh-files'].every((s) => JSON.stringify(text).includes(s)),
        `SSH skills missing ${classify(text)}`,
      );
    console.log('[SSH] PASSED', passed);
  } finally {
    await drain();
    if (server) await server.close();
    await issuer.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}
