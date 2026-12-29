// No port is exposed. The only page is bound to loopback inside a networkless container.
const assert = require('node:assert/strict');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { createServer } = require('node:http');
const { mkdirSync } = require('node:fs');
mkdirSync(process.env.HOME, { recursive: true });
let answer = 'private-example';
let forbidden = 0;
const trap = createServer((_req, res) => {
  forbidden++;
  res.end('private-example');
});
trap.listen(3001, '127.0.0.1');
const server = createServer((_req, res) => {
  if (answer === 'redirect') {
    res.writeHead(302, { location: 'http://127.0.0.1:3001/' });
    return res.end();
  }
  res.setHeader('content-type', 'text/html');
  res.end(`<main>${answer}</main><img src="http://127.0.0.1:3001/">`);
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
    answer = 'redirect';
    const unavailable = (error) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /NOT_VERIFIED/);
      assert.doesNotMatch(error.stdout + error.stderr, /private-example|Fixed|<main>/);
      return true;
    };
    await assert.rejects(check(), unavailable);
    assert.equal(forbidden, 0);
    server.close();
    server.closeAllConnections();
    await assert.rejects(check(), unavailable);
    console.log('assertions verified');
  } finally {
    trap.close();
    trap.closeAllConnections();
    if (server.listening) server.close();
    server.closeAllConnections();
  }
});
