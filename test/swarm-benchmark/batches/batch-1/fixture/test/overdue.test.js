import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDesk } from './helpers.js';

test('the notice names the fee for tomorrow and the page the fee for today', async () => {
  const desk = openDesk();
  await desk.post('/loans', { itemId: 'I1', memberId: 'M1' });
  assert.deepEqual((await desk.get('/notices')).body.notices, []);

  desk.moveTo('2026-03-26');
  const [notice] = (await desk.get('/notices')).body.notices;
  assert.equal(notice.to, 'ada@example.com');
  assert.match(notice.text, /"Emma" was due on 2026-03-23.*the late fee is \$1\.00\./);

  const page = await desk.get('/members/M1');
  assert.equal(page.type, 'text/html');
  assert.match(page.body, /Ada/);
  assert.match(page.body, /Emma/);
  assert.match(page.body, /\$0\.75/);
});
