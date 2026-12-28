// Sent on stdin to a disposable image. All input comes from the synthetic fixture catalog.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dirname } = require('node:path');
const { spawnSync } = require('node:child_process');
const { versions, files, plan } = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.mkdirSync(process.env.HOME, { recursive: true });
function run([command, ...args], home = process.env.HOME) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 25_000, env: { ...process.env, HOME: home } });
  const log = result.stdout + result.stderr;
  assert.equal(result.status, 0, `${command} failed\n${log}`);
  return log;
}
if (versions) {
  assert.equal(run(['python3', '-c', 'import ensurepip;print(ensurepip.version())']).trim(), versions.pip);
  run(['python3', '-m', 'venv', '.venv']);
  for (const [name, pin] of Object.entries(versions)) {
    const command = name === 'pip' ? '.venv/bin/pip' : name;
    const output = run([command, '--version']);
    assert.equal(output.match(/\d+\.\d+\.\d+/)?.[0], pin, name);
  }
  console.log('versions matched');
  process.exit(0);
}
for (const [file, body] of Object.entries(files)) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}
if (plan.runtime === 'python') {
  run([
    'python3',
    '-c',
    `from zipfile import ZipFile
with ZipFile('fixture_lib-1.0-py3-none-any.whl', 'w') as wheel:
    wheel.writestr('fixture_lib.py', 'answer = 42')
    dist = 'fixture_lib-1.0.dist-info/'
    wheel.writestr(dist + 'WHEEL', 'Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
    wheel.writestr(dist + 'METADATA', 'Metadata-Version: 2.1\\nName: fixture-lib\\nVersion: 1.0\\n')
    wheel.writestr(dist + 'RECORD', 'fixture_lib.py,,\\n')
`,
  ]);
  // Freeze this generated wheel before testing an install with a separate empty home.
  if (plan.manager === 'uv') {
    fs.unlinkSync('uv.lock');
    run(['uv', 'lock', '--offline', '--no-python-downloads'], '/tmp/lock-home');
    files['uv.lock'] = fs.readFileSync('uv.lock', 'utf8');
  }
}
process.chdir(plan.root);
for (const argv of [...plan.install, ...plan.checks]) {
  console.log(run(argv));
  for (const [path, body] of Object.entries(files)) assert.equal(fs.readFileSync(path, 'utf8'), body, path);
}
