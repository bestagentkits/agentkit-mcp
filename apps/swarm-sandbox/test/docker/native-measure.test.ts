// Disposable Linux runner only. Copy next to stack.ts. One active workspace at a time.
// Local loopback registry, npm's private content cache, Wrangler's local snapshot implementation.
// This neither enables the broker cache nor measures a cross-workspace fork or Cloudflare billing.
import { createHash } from 'node:crypto';
import type { SandboxSpec } from '@agentkit-mcp/swarm';
import { test } from 'vitest';
import { checkpointOf, docker, type Stack, startStack, until } from './stack.js';

const now = () => performance.now();
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const fixed = "import one from 'fixture-dependency'; export const add = (a,b) => a + b + one - 1;\n";
const path = '/fixture-dependency/-/fixture-dependency-1.0.0.tgz';
const tarball = 'https://registry.npmjs.org' + path;
const ci = ['npm', 'ci', '--prefer-offline', '--no-audit', '--no-fund', '--ignore-scripts', '--fetch-retries=0', '--cache=/tmp/npm427'];
const modes = ['cold', 'warm-npm', 'native'] as const;
type Mode = typeof modes[number];
type Workspace = ReturnType<Stack['workspace']>;
let stage = 'start', invalid = 'operation failed';
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) { invalid = reason; throw Error(reason); }
}
async function run(ws: Workspace, argv: string[]) {
  const r = await ws.exec(argv, {timeoutMs: 20000, maxOutputBytes: 8192});
  check(!r.timedOut && !r.truncated && r.exitCode === 0, 'command did not complete cleanly');
  return r.output;
}
function one(stack: Stack) {
  const ids = stack.workspaces();
  check(ids.length === 1 && ids[0] && /^[0-9a-f]{64}$/.test(ids[0]), 'expected one stack workspace');
  return ids[0];
}
function scalar(text: string) {
  const value = Number(text);
  check(/^\d+$/.test(text) && Number.isSafeInteger(value) && value >= 0, 'missing v2 counter');
  return value;
}
const cpu = (id: string) => scalar(docker('exec', id, 'cat', '/sys/fs/cgroup/cpu.stat').match(/^usage_usec (\d+)$/m)?.[1] ?? '');
function stats(values: number[]) {
  const a = values.toSorted((x,y) => x-y), n = a.length, mid = Math.floor(n/2);
  check(n > 0 && a.every(x=> Number.isFinite(x) && x >= 0), 'invalid sample');
  return [((a[mid] ?? 0) + (a[Math.floor((n-1)/2)] ?? 0))/2, a[Math.ceil(.95*n)-1]!].map(x=>Number(x.toFixed(3)));
}

async function measure(stack: Stack, deadline: number) {
  const {baseSha, requests, deletedSnapshots, url} = stack.upstream;
  const spec: Omit<SandboxSpec, 'key'> = {
    target:{provider:'github', repositoryId:1, repository:'example/public', issue:null, baseBranch:'main', baseSha},
    installationId:null, capabilities:['repo.read','sandbox.exec','sandbox.packages'],
  };
  // Pin the synthetic upstream's exact tarball, generated once when the stack starts.
  stage = 'fixture';
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(url), 'expected loopback');
  const archive = await fetch(url + '/registry.npmjs.org' + path, {redirect:'error', signal:AbortSignal.timeout(5000)});
  check(archive.ok,'missing local tarball');
  const integrity = 'sha512-' + createHash('sha512').update(new Uint8Array(await archive.arrayBuffer())).digest('base64');
  const lock = JSON.stringify({name:'fixture',version:'1.0.0',lockfileVersion:3,requires:true,packages:{
    '':{name:'fixture',version:'1.0.0',dependencies:{'fixture-dependency':'1.0.0'}},
    'node_modules/fixture-dependency':{version:'1.0.0',resolved:tarball,integrity},
  }}) + '\n';
  const seed = stack.workspace('fixture-427',spec);
  let patch: Buffer, image: string;
  try {
    check((await seed.open()).origin === 'fresh','seed not fresh');
    image = docker('inspect','-f','{{.Image}}',one(stack));
    check(/^sha256:[0-9a-f]{64}$/.test(image),'unidentified image');
    await seed.write('package-lock.json', lock);
    await seed.write('src/add.js', fixed);
    patch = await seed.diff();
    check(patch.length>0,'empty fixture');
  } finally { await seed.destroy(); }
  console.log('QA427 INPUT',JSON.stringify({image,baseSha,patch:sha(patch),lock:sha(lock),cgroup:2,parallelism:1}));
  const downloads = () => requests.filter(r=>r.method==='GET' && r.url===tarball).length;
  async function job(mode: Mode, n: number, index: number, queued: number) {
    check(now() < deadline - 5000, 'time budget');
    const key = 'qa427-'+mode+'-'+n+'-'+index;
    const ws = stack.workspace(key,spec);
    const start=now(), queueMs=start-queued;
    let snapshot: string | null = null;
    try {
      stage=key+' open';
      const fresh=await ws.open(checkpointOf(baseSha,patch),patch);
      const openMs=now()-start;
      check(fresh.origin==='patch','fixture patch not applied');
      let id=one(stack);
      check(docker('inspect','-f','{{.Image}}',id)===image,'base image changed');
      check((await ws.diff()).equals(patch),'initial patch mismatch');
      let primeMs=0, setupMs=openMs;
      if(mode!=='cold'){
        stage=key+' prime';
        const t=now(), before=downloads();
        await run(ws,ci);
        check(downloads()-before===1,'prime did not fetch exactly one archive');
        check((await ws.diff()).equals(patch),'prime modified source');
        if(mode==='warm-npm'){
          await run(ws,['node','-e',"require('node:fs').rmSync('node_modules',{recursive:true})"]);
        }else{
          stage=key+' snapshot';
          snapshot=await ws.snapshot();
          check(snapshot,'no snapshot id');
          check(one(stack)===id,'workspace changed before simulated loss');
          docker('kill',id);
        }
        primeMs=now()-t;
      }
      stage=key+' setup';
      const before=downloads(), begin=now();
      if(mode==='native'){
        const restored=await ws.open(checkpointOf(baseSha,patch,snapshot),patch);
        setupMs=now()-begin;
        check(restored.origin==='snapshot','restore fell back or reattached');
        const previous=id;
        id=one(stack);
        check(id!==previous,'container not replaced');
      }
      check(docker('exec',id,'cat','/proc/self/cgroup')==='0::/', 'private cgroup v2 required');
      const cpuBefore=cpu(id);
      if(mode!=='native'){
        const t=now();
        await run(ws,ci);
        setupMs+=now()-t;
      }
      const count=downloads()-before;
      check(count===(mode==='cold'?1:0),'cache/restore did not match expected archive reads');
      stage=key+' test';
      const t=now();
      const out=(await run(ws,['npm','test'])).replace(/\x1b\[[0-9;]*m/g,'');
      const testMs=now()-t;
      for(const expected of ['tests 1','pass 1','fail 0']){
        check(out.split('\n').some(line=>line.trim().replace(/^(?:#|ℹ)\s+/,'')===expected),'missing exact Node test summary');
      }
      const cpuMs=(cpu(id)-cpuBefore)/1000;
      const peakMiB=scalar(docker('exec',id,'cat','/sys/fs/cgroup/memory.peak'))/1048576;
      const storageKiB=scalar(docker('exec',id,'du','-sk','/workspace').split(/\s/)[0] ?? '');
      check(cpuMs>0 && peakMiB>0 && storageKiB>0,'invalid resource data');
      check((await ws.read('package-lock.json')).toString()===lock && (await ws.diff()).equals(patch), 'lock or source changed');
      check(!requests.some(r=>r.authorized),'unexpected upstream credential');
      return {queueMs,openMs,primeMs,setupMs,testMs,cpuMs,peakMiB,storageKiB,proxyMicroUsd:(setupMs+testMs)*20.56/1000};
    } finally {
      await ws.destroy();
      if(snapshot) check(deletedSnapshots.includes(snapshot),'missing snapshot deletion');
      await until(()=>stack.workspaces().length===0,5000);
    }
  }
  for(const mode of modes)for(const n of [1,10]){
    const samples: Awaited<ReturnType<typeof job>>[]=[];
    const queued=now();
    for(let i=0;i<n;i++){
      const row=await job(mode,n,i,queued);
      samples.push(row);
      console.log('QA427 SAMPLE',JSON.stringify({mode,n,i,...row}));
    }
    const keys=Object.keys(samples[0]!) as (keyof typeof samples[number])[];
    const medianP95=Object.fromEntries(keys.map(k=>[k,stats(samples.map(r=>r[k]))]));
    const microUsdPerPass=samples.reduce((sum,r)=>sum+r.proxyMicroUsd,0)/n;
    console.log('QA427 BATCH',JSON.stringify({mode,n,passes:samples.length,archiveAvoided:mode==='cold'?0:n,
      snapshotRestores:mode==='native'?n:0,medianP95,microUsdPerPass,wallMs:now()-queued}));
  }
  check(deletedSnapshots.length===11,'snapshot deletion count');
}

test('QA427 cold, warm npm and same-workspace restore', {timeout:590000},async()=>{
  const deadline=now()+540000;
  let stack: Stack | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    stack=await startStack();
    const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{invalid='time budget'; reject(Error(invalid))}, Math.max(0,deadline-now()))});
    await Promise.race([measure(stack,deadline),timeout]);
  } catch {
    // Do not echo Wrangler logs, URLs, credentials or unchecked command output.
    throw Error('QA427 incomplete at '+stage+' ('+invalid+'). No valid result for unfinished batches.');
  } finally {
    if(timer)clearTimeout(timer);
    if(stack){
      try { await stack.close(); check(stack.workspaces({stopped:true}).length===0,'cleanup incomplete'); }
      catch { throw Error('QA427 failed to confirm stack cleanup'); }
    }
  }
  console.log('QA427 COMPLETE: 33 checks, 11 restores. Local stack only. No billing result.');
});
