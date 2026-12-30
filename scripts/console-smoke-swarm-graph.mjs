// The task graph at the size no scripted run reaches: a made-up run of 50 tasks, answered to the console in
// place of the gateway, where task 17 waits for task 4 and task 31 is blocked by the failed task 26.

const RUN = `swr_${'5'.repeat(32)}`;
const STATES = { 4: 'running', 17: 'pending', 26: 'failed', 31: 'blocked' };
const AFTER = { 17: [4], 31: [26] };

const assignments = Array.from({ length: 50 }, (_, index) => {
  const number = index + 1;
  const state = STATES[number] ?? 'succeeded';
  return {
    id: `t${number}`,
    number,
    title: number === 9 ? '<b>not markup</b>' : `Check the part ${number}`,
    state,
    attempts: state === 'pending' || state === 'blocked' ? 0 : 1,
    dependsOn: (AFTER[number] ?? []).map((other) => `t${other}`),
    reason: null,
    effects: [],
    actualMicros: 0,
  };
});

/** Shared with the event-to-screen measurement. Each page gets its own copy. */
export function fiftyTasks() {
  const now = Date.now();
  return {
    runId: RUN,
    goal: 'Check the fifty parts of the shop',
    profile: 'research',
    state: 'active',
    finished: false,
    cancelRequested: false,
    pausedByOwner: false,
    stale: false,
    reason: null,
    repository: null,
    clientId: 'smoke-agent',
    assignments: structuredClone(assignments),
    content: { state: 'none', availableUntil: null, runtimeDeletion: null },
    spend: {
      capMicros: 5_000_000,
      actualMicros: 100_000,
      heldMicros: 0,
      unknownMicros: 0,
      remainingMicros: 4_900_000,
      simulated: true,
    },
    createdAt: now - 60_000,
    deadlineAt: now + 3_600_000,
    expiresAt: now + 86_400_000,
    lastSeq: 0,
  };
}

/** @param {{ page: any, origin: string, check: (ok: unknown, message: string) => void, shoot: (name: string) => Promise<void> }} smoke */
export async function smokeSwarmGraph({ page, origin, check, shoot }) {
  const run = fiftyTasks();
  const base = `**/console/api/v1/swarm/runs/${RUN}`;
  const sent = [];
  await page.route(base, (route) => route.fulfill({ json: run }));
  await page.route(`${base}/events*`, (route) =>
    route.fulfill({
      json: { runId: RUN, state: run.state, finished: false, events: [], nextAfter: 0, lastSeq: 0 },
    }),
  );
  await page.route(`${base}/commands`, (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: run });
  });

  await page.goto(`${origin}/console/swarm/${RUN}`);
  await page.getByRole('tab', { name: /^Tasks/ }).click();
  const graph = page.getByRole('region', { name: 'Task graph' }).locator('section.swarm-graph');
  const nodes = graph.locator('.swarm-graph-node');
  await nodes.first().waitFor();
  const links = await graph
    .locator('.swarm-graph-edge')
    .evaluateAll((all) => all.map((edge) => `${edge.dataset.from}>${edge.dataset.to}`).sort());
  check((await nodes.count()) === 5 && links.join() === 't26>t31,t4>t17', `50 tasks are drawn as 5 boxes (${links})`);
  const label = (id) => graph.locator(`[data-node="${id}"]`).getAttribute('aria-label');
  check(
    (await label('t17')).includes('Depends on Task 4.') && (await label('t31')).includes('Depends on Task 26.'),
    '17 says that it waits for 4, and 31 that it needs 26',
  );
  const readable = () =>
    graph
      .locator('text')
      .first()
      .evaluate((text) => text.getBoundingClientRect().height);
  check((await readable()) >= 12, 'the graph is readable on a phone without zooming');
  await shoot('swarm-graph-grouped');

  // One stop for Tab, then the arrow keys; Enter leads to the card of the task or opens a group.
  const focusedNode = () => page.evaluate(() => document.activeElement?.getAttribute('data-node') ?? '');
  await page.getByRole('button', { name: 'Fit all' }).focus();
  await page.keyboard.press('Tab');
  if ((await focusedNode()) === '') await page.keyboard.press('Tab');
  const first = await focusedNode();
  check(first !== '' && (await graph.locator('[tabindex="0"]').count()) === 1, 'the graph is one stop for Tab');
  await page.keyboard.press('ArrowRight');
  check((await focusedNode()) !== first, 'the arrow keys move between tasks');
  await page.keyboard.press('Home');
  for (let i = 0; i < 5 && !(await focusedNode()).startsWith('['); i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.swarm-graph-node').length === 50);
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-node'), undefined, { timeout: 3_000 });
  check((await focusedNode()) !== '', 'opening the group keeps the focus in the graph');
  check(
    await page.evaluate(() => !document.querySelector('main b') && !document.querySelector('.swarm-graph b')),
    'a title in the graph is text, never markup',
  );
  await page.mouse.move(0, 0); // a resting pointer over a node would take the highlight
  await graph.locator('[data-node="t31"]').focus();
  check(
    (await graph.locator('.swarm-graph-edge.is-near').getAttribute('data-from')) === 't26',
    'the arrows of the focused task stand out',
  );
  await shoot('swarm-graph-open');
  const width = () => graph.locator('svg').evaluate((svg) => svg.getBoundingClientRect().width);
  // The screenshot matrix just resized from desktop to phone. Wait for the ResizeObserver
  // and the resulting render before taking a baseline for the zoom control.
  await graph.evaluate(
    (box) =>
      new Promise((resolve) => {
        function measured() {
          if (box.querySelector('svg').getBoundingClientRect().width <= box.clientWidth + 1) resolve();
          else requestAnimationFrame(measured);
        }
        measured();
      }),
    undefined,
    { timeout: 3000 },
  );
  const full = await width();
  // The picture is drawn again after the click, so its width is waited for.
  const widthBecomes = (larger) =>
    page
      .waitForFunction(
        ([before, more]) => {
          const now = document.querySelector('.swarm-graph svg').getBoundingClientRect().width;
          return more ? now > before : now < before;
        },
        [full, larger],
        { timeout: 3_000 },
      )
      .then(
        () => true,
        () => false,
      );
  await page.getByRole('button', { name: 'Zoom in' }).click();
  check(await widthBecomes(true), 'zooming in enlarges the graph');
  await page.getByRole('button', { name: 'Fit all' }).click();
  check(await widthBecomes(false), 'fitting all makes a tall graph smaller');
  check(
    await graph.evaluate((box) => {
      const picture = box.querySelector('svg').getBoundingClientRect();
      return picture.height <= box.clientHeight && picture.width <= box.clientWidth;
    }),
    'all of a very large graph is inside its box after fitting',
  );
  await page.mouse.move(0, 0); // a resting pointer over a node would take the highlight
  await graph.locator('[data-node="t31"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.id === 'task-t31');
  check(true, 'Enter on a task leads to its card');

  // Directions go to one task, by its number.
  await page.locator('#task-t4 summary', { hasText: 'Send new directions' }).click();
  await page.locator('#task-t4 textarea').fill('Skip the slow part');
  await shoot('swarm-graph-steer');
  await page.locator('#task-t4').getByRole('button', { name: 'Send' }).click();
  await page.getByText('Sent. The agent reads it', { exact: false }).waitFor();
  check(
    sent.length === 1 && sent[0].action === 'steer' && sent[0].issue === 4 && sent[0].requestId,
    'new directions name the task they are for',
  );
  check(
    (await page.locator('#task-t31 summary', { hasText: 'Send new directions' }).count()) === 0,
    'a task nobody works on takes no directions',
  );
  check((await page.evaluate(() => window.__violations.length)) === 0, 'the graph breaks no content security policy');

  await page.unroute(base);
  await page.unroute(`${base}/events*`);
  await page.unroute(`${base}/commands`);
}
