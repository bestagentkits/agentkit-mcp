// No port is exposed. The only page is bound to loopback inside a networkless container.
const assert = require('node:assert/strict');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { createServer } = require('node:http');
const { mkdirSync } = require('node:fs');
mkdirSync(process.env.HOME, { recursive: true });
let answer = 'private-example';
const server = createServer((_req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<main>${answer}</main>`);
});
server.listen(3000, '127.0.0.1', async () => {
  try {
    const check = () => execFile('swarm-browser-check', ['3000', 'main', 'Fixed'], { timeout: 28_000 });
    await assert.rejects(check(), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stdout, /not ok 1 - preview text/);
      assert.doesNotMatch(error.stdout + error.stderr, /private-example|Fixed|<main>/);
      return true;
    });
    answer = 'Fixed';
    const { stdout } = await check();
    assert.match(stdout, /^ok 1 - preview text$/m);
    assert.match(stdout, /# pass 1/);
    console.log('assertions verified');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
