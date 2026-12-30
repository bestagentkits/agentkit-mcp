/**
 * These programs run through Sandbox.exec, never in the Worker. Only constants are code.
 * Every phase uses a new private checkout in /tmp, even after a snapshot restore. No Git remote,
 * index, install directory or configuration from the agent's home is inherited by a test.
 */
export const PREPARE = String.raw`
const {execFileSync:run}=require('node:child_process')
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
const [dir,base,phase,registry]=process.argv.slice(1)
const npmLocks=Object.create(null)
let pinBudget=128
if (!/^\/tmp\/ak-test-[a-f0-9-]{36}$/.test(dir)||!/^[a-f0-9]{40}$/.test(base)) process.exit(78)
fs.mkdirSync(dir,{mode:0o700})
const src=dir+'/source',home=dir+'/home'
fs.mkdirSync(src);fs.mkdirSync(home)
const env={...process.env,HOME:home,GIT_INDEX_FILE:dir+'/index',GIT_NO_REPLACE_OBJECTS:'1',GIT_CONFIG_NOSYSTEM:'1'}
function git(...args){
 return run('git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.autocrlf=false','-c','core.fileMode=true','-c','core.excludesFile=/dev/null',...args],{env,maxBuffer:4194304})
}
git('read-tree',base)
if(phase==='patch'){
 // Match the sandbox capture of tracked-but-ignored files without changing the agent's index.
 const tracked=run('git',['-c','core.fsmonitor=false','ls-files','--cached','--ignored','--exclude-standard','-z'],{maxBuffer:4194304})
 if(tracked.length) run('git',['--literal-pathspecs','-c','core.fsmonitor=false','add','-f','--pathspec-from-file=-','--pathspec-file-nul'],{env,input:tracked})
 git('add','-A')
}
const tree=git('write-tree').toString().trim()
const entries=git('ls-tree','-rlz',tree).toString().split('\0').filter(Boolean)
let bytes=0
if(entries.length>50000)process.exit(78)
for(const line of entries){
 const parts=line.slice(0,line.indexOf('\t')).split(/\s+/)
 if(parts[1]!=='blob'||!Number.isSafeInteger(Number(parts[3])))process.exit(78)
 bytes+=Number(parts[3])
 if(bytes>536870912)process.exit(79)
}
git('checkout-index','--all','--prefix='+src+'/')
const files=Object.create(null), hash=crypto.createHash('sha256'), tests=crypto.createHash('sha256')
const manifest=/^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.nvmrc|\.node-version|\.tool-versions|\.python-version|pyproject\.toml|requirements\.txt|uv\.lock|go\.mod|Cargo\.toml|Makefile|AGENTS\.md|binding\.gyp|pytest\.ini|\.gitlab-ci\.yml)$/
const entrypoints=crypto.createHash('sha256')
let total=0,testFiles=0
const list=git('ls-files','-z').toString().split('\0').filter(Boolean).sort()
if(list.length>50000)process.exit(78)
for(const name of list){
 const leaf=path.basename(name), file=src+'/'+name, lock=/^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|uv\.lock)$/.test(leaf)
 if(/(^|\/)(\.venv|node_modules)\//.test(name))process.exit(78)
 const meta=manifest.test(leaf)||/^\.github\/workflows\/[^/]+\.ya?ml$/.test(name)
 const test=/\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test[s]?\/.*\.[cm]?[jt]sx?$|(^|\/)test[^/]*\.py$|_test\.py$/.test(name)
 if(!meta&&!test)continue
 const st=fs.lstatSync(file)
 if(!st.isFile()||st.size>16*1024*1024)process.exit(78)
 const data=fs.readFileSync(file)
 if(leaf==='package.json'){
   const scripts=JSON.parse(data.toString())?.scripts??{}
   for(const nameOfScript of Object.keys(scripts).sort()){
     entrypoints.update(name+'\0'+nameOfScript+'\0'+JSON.stringify(scripts[nameOfScript])+'\0')
   }
 }else if(['Makefile','pytest.ini','pyproject.toml'].includes(leaf))entrypoints.update(name+'\0').update(data)
 if(test)testFiles++
 if(test)tests.update(name+'\0').update(crypto.createHash('sha256').update(data).digest())
 if(meta)hash.update(name+'\0').update(crypto.createHash('sha256').update(data).digest())
 // Return a bounded set of public SRI pins, never a complete lockfile or a private URL.
 if(registry==='npm-ci-v1' && pinBudget>0 && (leaf==='package-lock.json'||leaf==='npm-shrinkwrap.json')){
   try{
     const pins=Object.create(null)
     const packages=JSON.parse(data.toString()).packages
     for(const dependency of Object.values(packages)){
       const url=dependency?.resolved,pin=dependency?.integrity
       if(!url||!pin||typeof url!=='string'||typeof pin!=='string'||url.length>256||
        !/^https:\/\/registry\.npmjs\.org\/[a-zA-Z0-9@._~\/-]+\.tgz$/.test(url)||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pin)) continue
       pins[url]=pin
       if(--pinBudget===0)break
     }
     if(Object.keys(pins).length)npmLocks[name]=pins
   }catch{}
 }
 const body=meta?(lock?data.subarray(0,1024):data).toString():''
 total+=body.length+name.length
 if(total>390000)process.exit(78)
 files[name]=body
}
const versions={}
for(const cmd of ['node','npm','pnpm','yarn','yarn4','bun','python3','uv','pip']){
 try{
  const text=run(cmd==='pip'?'python3':cmd,cmd==='pip'?['-c','import ensurepip;print(ensurepip.version())']:['--version'],{cwd:home,timeout:3500,stdio:['ignore','pipe','ignore'],env:{...env,CI:'1',COREPACK_ENABLE_NETWORK:'0'}}).toString()
  versions[cmd]=text.match(/\d+\.\d+\.\d+/)?.[0]
 }catch{}
}
console.log(JSON.stringify({files,npmLocks,versions,tree,testFiles,entrypoints:entrypoints.digest('hex'),platform:process.platform+'-'+process.arch,inputs:hash.digest('hex'),tests:tests.digest('hex')}))
`;

/** Independent of the repository's command output. No commands are assembled from strings. */
export const RUN_CHECK = String.raw`set -eu
base="$1"
root="$2"
shift 2
cd "$base/source/$root"
case "$(pwd -P)/" in "$base/source/"*) ;; *) exit 78;; esac
export HOME="$base/home" CI=1 TMPDIR="$base/home"
export PIP_CONFIG_FILE=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
export UV_PYTHON_DOWNLOADS=never UV_NO_PROGRESS=1 YARN_ENABLE_TELEMETRY=0
export npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false
export YARN_ENABLE_IMMUTABLE_INSTALLS=true YARN_IGNORE_PATH=1
export COREPACK_ENABLE_NETWORK=0
ulimit -f 262144
"$@" &
child=$!
while kill -0 "$child" 2>/dev/null; do
  used=$(du -sk -- "$base" | cut -f1)
  if [ "$used" -gt 1048576 ]; then kill "$child" 2>/dev/null || true; exit 79; fi
  sleep 0.3
done
wait "$child"
`;

/** A lock, manifest, test or other tracked source changed by install/test invalidates the result. */
export const UNCHANGED = String.raw`set -eu
export GIT_INDEX_FILE="$1/index" GIT_WORK_TREE="$1/source" GIT_NO_REPLACE_OBJECTS=1
export GIT_DIR="$(git rev-parse --absolute-git-dir)"
cd "$1/source"
git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.fileMode=true add -u --renormalize .
[ "$(git write-tree)" = "$2" ]
cd "$3"
for lock in package-lock.json npm-shrinkwrap.json yarn.lock bun.lockb bun.lock pnpm-lock.yaml uv.lock; do
  if [ -e "$lock" ]; then git ls-files --error-unmatch -- "$lock" >/dev/null; fi
done
[ "$(du -sk -- "$1" | cut -f1)" -le 1048576 ]
`;
