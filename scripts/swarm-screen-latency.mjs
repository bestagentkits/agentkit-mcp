#!/usr/bin/env node
// Measure the real overview in Chromium with a scripted run. Only the public HTML and assets can go
// to staging, only with --staging. Session, state, events and controls always stay in this process.
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fiftyTasks } from './console-smoke-swarm-graph.mjs';
import { reviewReplay } from './swarm-review-replay.mjs';

const SAMPLES = 20;
const TARGET_MS = 2_000;
const mode = process.argv[2];
const staging = mode === '--staging';
if (process.argv.length > 3 || ![undefined, '--staging', '--sample', '--replay'].includes(mode)) {
  console.error('Usage: node scripts/swarm-screen-latency.mjs [--staging | --sample | --replay < timings.json]');
  process.exit(2);
}
const origin = staging ? 'https://staging.mcp.agentkit.best' : 'https://console.test';
const run = fiftyTasks();
// Keep the waiting, failed and blocked cases. The other 47 agents report activity together.
const working = run.assignments.filter(({ state }) => state === 'running' || state === 'succeeded');
for (const task of working) task.state = 'running';
const path = `/console/swarm/${run.runId}`;
const base = `/console/api/v1/swarm/runs/${run.runId}`;
const events = [];
let review;
let polls = 0;

async function fixture(page) {
  let assets;
  if (!staging) {
    const { buildConsole } = await import('../packages/console/build.mjs');
    await buildConsole({ log: () => {} });
    assets = (await import('../packages/console/generated/console-assets.js')).default;
  }
  const scopes = ['swarm:manage'];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || request.method() !== 'GET') return route.abort();
    const { pathname } = url;
    if (pathname === path || /^\/console\/assets\/app-[\w-]+\.(js|css)$/.test(pathname)) {
      if (staging) return route.fulfill({ response: await route.fetch({ maxRedirects: 0 }) });
      if (pathname === path) return route.fulfill({ contentType: 'text/html', body: assets.index });
      return route.fulfill(assets.files[pathname.split('/').at(-1)]);
    }
    if (pathname === '/console/session') {
      return route.fulfill({ json: { session: { subject: 'sample', scopes, expiresAt: run.expiresAt } } });
    }
    if (pathname === '/console/api/v1/capabilities') {
      return route.fulfill({
        json: {
          server: { environment: 'fixture', version: '0.0.0' },
          auth: { scopesSupported: scopes },
          modules: [{ id: 'swarm', enabled: true }],
        },
      });
    }
    if (pathname === '/console/api/v1/swarm/controls') {
      return route.fulfill({ json: { stoppedApps: [], stoppedAt: null } });
    }
    if (pathname === base) return route.fulfill({ json: run });
    if (review && pathname === `${base}/result`) return route.fulfill({ json: review.result() });
    if (pathname === `${base}/events`) {
      polls++;
      const after = Number(url.searchParams.get('after'));
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const chunk = events.slice(after, after + limit);
      const { runId, state, finished, lastSeq } = run;
      return route.fulfill({
        json: { runId, state, finished, events: chunk, nextAfter: after + chunk.length, lastSeq },
      });
    }
    return route.abort();
  });
}

async function bursts(page) {
  await page.waitForFunction(() => document.querySelectorAll('.swarm-tasks .swarm-card').length === 50);
  await page.locator('#task-t4').evaluate((card) => card.scrollIntoView({ block: 'center' }));
  const samples = [];
  for (let i = 0; i < SAMPLES; i++) {
    // Sweep a four-second window in a different order from the polls. A single burst per sample
    // keeps each marker on the overview until it is observed, even when the target is missed.
    await delay(100 + ((7 * i) % SAMPLES) * 200);
    const text = `Activity sample ${i + 1}.`;
    const at = Date.now();
    const start = performance.now();
    for (const { id } of working) {
      events.push({
        version: 1,
        seq: ++run.lastSeq,
        at,
        type: 'activity',
        assignmentId: id,
        attemptId: null,
        text,
        data: {},
      });
    }
    // The poll, status refresh, rendering and a paint opportunity all count. Stay on the overview.
    await page.waitForFunction(
      (marker) => {
        const line = [...document.querySelectorAll('#task-t4 p.meta')].find((p) => p.textContent.includes(marker));
        if (!line?.checkVisibility()) return false;
        const { top, bottom } = line.getBoundingClientRect();
        if (top < 0 || bottom > innerHeight || document.hidden) return false;
        return new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(() => painted(true))));
      },
      text,
      { timeout: 15_000 },
    );
    samples.push(Math.ceil(performance.now() - start));
  }
  return samples;
}

async function measure(page) {
  await fixture(page);
  await page.goto(origin + path);
  const samples = review ? await review.play(page) : await bursts(page);
  const sorted = samples.toSorted((a, b) => a - b);
  const p95 = sorted[Math.ceil(samples.length * 0.95) - 1];
  console.log(
    JSON.stringify({
      assets: staging ? 'staging' : 'local',
      api: 'synthetic',
      timings: review?.source ?? 'synthetic bursts',
      width: page.viewportSize().width,
      tasks: run.assignments.length,
      active: review ? undefined : working.length,
      polls,
      samplesMs: samples,
      p95Ms: p95,
      targetMs: TARGET_MS,
    }),
  );
  if (p95 >= TARGET_MS) process.exitCode = 1;
}

let browser;
try {
  if (mode === '--sample' || mode === '--replay') review = reviewReplay(mode, run, events);
  const { chromium } = createRequire(import.meta.url)('playwright');
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await measure(page);
} catch (error) {
  console.error(
    'Measurement incomplete. Check the timing input, Playwright, Chromium and the console build.',
    error.name,
  );
  process.exitCode = 2;
} finally {
  await browser?.close();
}
