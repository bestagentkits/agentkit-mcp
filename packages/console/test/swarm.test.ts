import type { SwarmApprovalView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { SWARM_LIMITS } from '../../core/src/swarm/limits.js';
import { NAV, navListed, navLock, TITLES } from '../src/app/app.js';
import {
  attachedFilesLeft,
  boundText,
  canResume,
  canStopAll,
  contentStateOf,
  countAmounts,
  countLimits,
  dayEndLabel,
  describeEvent,
  diffLineKind,
  diffsIn,
  effectLink,
  fileName,
  fileStatus,
  fileUntil,
  formatCap,
  formatMoney,
  groupRuns,
  isContentGone,
  isPatch,
  LIMIT_RANGE,
  lastActivity,
  lastCheckpointAt,
  limitAmount,
  limitLabel,
  modelLabel,
  monthEndLabel,
  neededFrom,
  OPEN_LIMIT_BYTES,
  openRequests,
  parseCap,
  parseLimit,
  progressLabel,
  proseOf,
  raiseBound,
  reasonLabel,
  runStatus,
  runTitle,
  runtimeCopies,
  type SwarmEvent,
  type SwarmFile,
  spendAmounts,
  spendLabel,
  spendNow,
  spendSplit,
  splitRequests,
  stoppingLabel,
  suggestedCap,
  suggestedLimit,
  TEXT_LIMITS,
  textOf,
  timelineRows,
  titleOf,
  unsettledNote,
  usedTodayLabel,
  whyDeleted,
  whyNotOpen,
} from '../src/app/swarm.js';

const event = (seq: number, type: SwarmEvent['type'], more: Partial<SwarmEvent> = {}): SwarmEvent => ({
  version: 1,
  seq,
  at: seq * 1_000,
  type,
  assignmentId: null,
  attemptId: null,
  text: null,
  data: {},
  ...more,
});
const run = (state: Parameters<typeof runStatus>[0]['state'], more = {}) => ({
  state,
  finished: ['completed', 'partial', 'failed', 'cancelled', 'expired'].includes(state),
  cancelRequested: false,
  ...more,
});

describe('token and tool call limits', () => {
  it('names only the limits that were set, with what is used', () => {
    expect(countLimits({})).toEqual([]);
    expect(countLimits({ maxToolCalls: 40 })).toEqual([['Tool call limit', '40 tool calls']]);
    expect(countAmounts({ tokens: { max: 500_000, used: 12_345 } })).toEqual([['Tokens', '12,345 of 500,000']]);
  });
});

describe('what a run used', () => {
  const capped = {
    capMicros: 1_000_000,
    actualMicros: 250_000,
    chargedMicros: 250_000,
    heldMicros: 100_000,
    unknownMicros: 0,
    remainingMicros: 650_000,
  } as SwarmRunView['spend'];
  const open = { ...capped, capMicros: null, remainingMicros: null };

  it('is shown against its limit', () => {
    expect(spendLabel(capped)).toBe('$0.25 metered · $0.25 charge of $1.00 · $0.10 reserved');
    expect(spendAmounts(capped)).toEqual([
      ['Metered', '$0.25'],
      ['Simulated charge', '$0.25'],
      ['Reserved', '$0.10'],
      ['Left', '$0.65'],
      ['Limit', '$1.00'],
    ]);
    expect(unsettledNote({ ...capped, unknownMicros: 20_000 })).toBe(
      'Up to $0.12 more may be counted when pending costs settle.',
    );
    expect(unsettledNote({ ...capped, heldMicros: 0 })).toContain('still being settled');
  });

  it('separates over-cap usage from the simulated charge and preserves a reported zero', () => {
    const over = {
      ...capped,
      actualMicros: 6_000_000,
      capMicros: 5_000_000,
      chargedMicros: 5_000_000,
      heldMicros: 0,
      remainingMicros: 0,
    };
    expect(spendAmounts(over)).toEqual([
      ['Metered', '$6.00'],
      ['Simulated charge', '$5.00'],
      ['Reserved', '$0.00'],
      ['Left', '$0.00'],
      ['Limit', '$5.00'],
    ]);
    expect(spendAmounts({ ...over, chargedMicros: 0 })[1]).toEqual(['Simulated charge', '$0.00']);
    expect(spendLabel(over)).toContain('$6.00 metered · $5.00 charge of $5.00');
  });

  it('keeps unresolved usage separate and bounds pending estimates by the remaining chargeable amount', () => {
    const pending = {
      ...capped,
      actualMicros: 990_001,
      chargedMicros: 990_001,
      heldMicros: 8_000,
      unknownMicros: 2_000,
      remainingMicros: 0,
    };
    expect(spendAmounts(pending)).toEqual([
      ['Metered', '$0.990001'],
      ['Simulated charge', '$0.990001'],
      ['Reserved', '$0.008'],
      ['Unconfirmed', '$0.002'],
      ['Left', '$0.00'],
      ['Limit', '$1.00'],
    ]);
    expect(unsettledNote(pending)).toBe('Up to $0.009999 more may be counted when pending costs settle.');
    expect(unsettledNote({ ...pending, chargedMicros: 1_000_000 })).not.toContain('more');
  });

  it('labels a legacy estimate, caps it and keeps sub-cent differences visible', () => {
    const { chargedMicros: _, ...older } = capped;
    const legacy = { ...older, actualMicros: 123, capMicros: 1, remainingMicros: 0 } as SwarmRunView['spend'];
    expect(spendAmounts(legacy).slice(0, 2)).toEqual([
      ['Metered', '$0.000123'],
      ['Estimated charge', '$0.000001'],
    ]);
    expect(spendLabel(legacy)).toContain('$0.000001 estimated charge of $0.000001');
    expect(spendAmounts({ ...legacy, capMicros: null, remainingMicros: null })[1]).toEqual([
      'Estimated charge',
      '$0.000123',
    ]);
  });

  it('is split into the AI model and the workspace once workspace time counts', () => {
    expect(spendSplit(capped)).toBeNull();
    expect(spendSplit({ ...capped, modelMicros: 250_000, workspaceMicros: 0 })).toBeNull();
    expect(spendSplit({ ...capped, modelMicros: 110_000, workspaceMicros: 140_000 })).toBe(
      'AI model $0.11, workspace $0.14.',
    );
  });

  it('is shown without an amount left when there is no limit', () => {
    expect(spendLabel(open)).toBe('$0.25 metered · $0.25 charge, no limit · $0.10 reserved');
    expect(spendAmounts(open)).toEqual([
      ['Metered', '$0.25'],
      ['Simulated charge', '$0.25'],
      ['Reserved', '$0.10'],
      ['Limit', 'No limit'],
    ]);
    expect(unsettledNote(open)).toBe('The final cost is not known.');
  });
});

describe('Swarm navigation', () => {
  const item = NAV.flatMap((section) => section.items).find((entry) => entry.path === '/swarm');
  if (!item) throw new Error('The Swarm entry is missing');

  it('is listed only once the instance is known to run Swarm', () => {
    expect(navListed(item, undefined)).toBe(false);
    const swarm = (enabled: boolean) => [
      { id: 'swarm', enabled, status: '', servicePrincipals: false, enterprisePrincipals: false },
    ];
    expect(navListed(item, swarm(false))).toBe(false);
    expect(navListed(item, swarm(true))).toBe(true);
  });

  it('opens for its owner scope, which the instance never advertises', () => {
    expect(navLock(item, ['mcp:manage'], ['swarm:read'])).toBe('needs swarm:manage');
    expect(navLock(item, ['swarm:manage'], ['swarm:read'])).toBeNull();
    expect(TITLES.swarm).toBe('Sessions');
  });

  it('leaves every entry of another module listed, on or off', () => {
    const others = NAV.flatMap((section) => section.items).filter((entry) => !entry.module);
    expect(others.every((entry) => navListed(entry, []))).toBe(true);
  });
});

describe('Swarm runs in words', () => {
  it('names the model and who runs it, without inventing a name', () => {
    expect(modelLabel({ provider: 'deepseek', model: 'deepseek-flash' })).toBe('DeepSeek Flash from DeepSeek');
    expect(modelLabel({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' })).toBe(
      'DeepSeek V4.1 Flash through your own OpenCode Go subscription',
    );
    expect(modelLabel({ provider: 'deepseek', model: 'deepseek-next' })).toBe('deepseek-next from DeepSeek');
    expect(modelLabel({ provider: 'openai-codex', model: 'gpt-6-luna' })).toBe(
      'GPT-6 Luna through your ChatGPT account',
    );
  });

  it('puts the runs that need the person first, then active, then finished', () => {
    const runs = [run('completed'), run('active'), run('waiting_budget'), run('paused'), run('waiting_approval')];
    const groups = groupRuns(runs);
    expect(groups.needsYou.map(({ state }) => state)).toEqual(['waiting_budget', 'waiting_approval']);
    expect(groups.active.map(({ state }) => state)).toEqual(['active', 'paused']);
    expect(groups.finished.map(({ state }) => state)).toEqual(['completed']);
  });

  it('asks nothing of the person once a run is being stopped', () => {
    const stopping = run('waiting_approval', { cancelRequested: true });
    expect(runStatus(stopping).label).toBe('Stopping');
    expect(neededFrom(stopping)).toBeNull();
  });

  it('never rounds an amount down to nothing', () => {
    expect(formatMoney(0)).toBe('$0.00');
    expect(formatMoney(1)).toBe('less than $0.01');
    expect(formatMoney(1_250_000)).toBe('$1.25');
  });

  it('never shows a limit smaller than what it allows', () => {
    expect(formatCap(1_004_999)).toBe('$1.01');
    expect(formatCap(1_000_000)).toBe('$1.00');
    expect(formatCap(1)).toBe('$0.01');
    expect(describeEvent(event(1, 'budget.cap_raised', { data: { capMicros: 1_004_999 } })).title).toContain('$1.01');
  });

  it('lets the person resume a pause, whoever made it', () => {
    expect(canResume({ state: 'paused', pausedByOwner: false })).toBe(true);
    // The runtime may still be finishing a step when the owner has already paused the run.
    expect(canResume({ state: 'active', pausedByOwner: true })).toBe(true);
    expect(canResume({ state: 'active', pausedByOwner: false })).toBe(false);
  });

  it('offers to stop everything unless Swarm is known to be stopped', () => {
    expect(canStopAll(undefined)).toBe(true);
    expect(canStopAll({ stoppedAt: null })).toBe(true);
    expect(canStopAll({ stoppedAt: 1 })).toBe(false);
  });

  it('claims no more than that runs are being stopped', () => {
    expect([0, 1, 2].map(stoppingLabel)).toEqual([
      'Swarm is stopped. No run was going.',
      'Stopping 1 run.',
      'Stopping 2 runs.',
    ]);
  });

  it('keeps an approval no agent used yet apart from the ones to decide', () => {
    const request = (state: string) => ({ state }) as SwarmApprovalView;
    const split = splitRequests([request('pending'), request('approved'), request('used'), request('denied')]);
    expect(split).toEqual({ waiting: [request('pending')], approved: [request('approved')] });
  });

  it('shows the cost that settled after the run ended', () => {
    const spend = (actualMicros: number) => ({ actualMicros }) as SwarmRunView['spend'];
    const ended = { runId: 'run_1', spend: spend(1) };
    expect(spendNow(ended, undefined)).toEqual(spend(1));
    expect(spendNow(ended, { runId: 'run_1', spend: spend(2) })).toEqual(spend(2));
    expect(spendNow(ended, { runId: 'run_2', spend: spend(3) })).toEqual(spend(1));
  });

  it('calls a link a pull request only when it is one of the run’s own repository', () => {
    const link = (receipt: string | null, target = 'acme/shop') =>
      effectLink({ kind: 'pull_request', target, receipt } as never, 'acme/shop');
    const own = 'https://github.com/acme/shop/pull/7';
    expect(link(own)).toEqual({ href: own, label: 'Open the draft pull request' });
    expect(link('https://github.com/Acme/Shop/pull/7')?.label).toBe('Open the draft pull request');
    expect(link('https://github.com/acme/shop/pulls')?.label).toBe('Look for the pull request on GitHub');
    for (const [url, host] of [
      ['https://github.com/other/shop/pulls', 'github.com'],
      ['https://github.com/other/shop/pull/7', 'github.com'],
      ['https://github.com/acme/shop/pull/7/files', 'github.com'],
      ['https://github.com.evil.test/acme/shop/pull/7', 'github.com.evil.test'],
      ['https://github.com@evil.test/acme/shop/pull/7', 'evil.test'],
      ['http://github.com/acme/shop/pull/7', 'github.com'],
    ] as const) {
      expect(link(url)?.label, url).toBe(`Open what it made on ${host}`);
    }
    expect(effectLink({ target: own, receipt: null } as never, null)?.label).toBe('Open what it made on github.com');
    expect(link(null)).toBeNull();
  });

  it('says limits, progress and reasons plainly', () => {
    expect(limitLabel(5_400_000)).toBe('1 hour 30 minutes');
    expect(limitLabel(3_600_000)).toBe('1 hour');
    expect(progressLabel([])).toBe('No agent has started yet');
    expect(progressLabel([{ state: 'succeeded' }, { state: 'running' }])).toBe('1 of 2 tasks finished');
    expect(reasonLabel({ code: 'deadline_exceeded', message: 'raw' })).toBe('It ran out of time.');
    expect(reasonLabel({ code: 'internal', message: 'raw' })).toBe('raw');
    expect(reasonLabel({ code: 'outcome_unknown', message: 'raw' })).toContain('What was saved is kept');
    expect(reasonLabel({ code: 'token_limit_reached', message: 'raw' })).toBe(
      'It used up its token limit. What was saved is kept. To go on, ask for a new run with a higher limit.',
    );
    expect(reasonLabel({ code: 'tool_call_limit_reached', message: 'raw' })).toBe(
      'It used up its tool call limit. What was saved is kept. To go on, ask for a new run with a higher limit.',
    );
    // A runtime that cannot do what was approved says so itself, and its sentence must reach the person.
    const message = 'This Swarm runtime cannot open pull requests yet. Ask its operator to connect the GitHub Worker';
    expect(reasonLabel({ code: 'invalid_request', message })).toBe(message);
    expect(reasonLabel(null)).toBeNull();
    expect(titleOf(`${'a'.repeat(200)}\nmore`)).toHaveLength(120);
  });

  it('accepts only a limit above the current one that the gateway would take', () => {
    // The bound is the gateway's; a part of a cent could not be typed.
    const most = raiseBound({ raisableToMicros: 20_009_999 });
    expect(most).toBe(20_000_000);
    expect(raiseBound({})).toBe(SWARM_LIMITS.largestLimitMicros);
    expect(suggestedCap(5_000_000, most)).toBe(10_000_000);
    expect(suggestedCap(15_000_000, most)).toBe(most);
    expect(parseCap('$7.50', 5_000_000, most)).toBe(7_500_000);
    expect(parseCap('12000', 50_000_000, raiseBound({}))).toBe(12_000_000_000);
    for (const text of ['', '5', '4.99', '20.01', '1e1', '-6', '6.001', 'ten']) {
      expect(parseCap(text, 5_000_000, most), text).toBeNull();
    }
  });
});

describe('the limits of the person', () => {
  it('can only be lowered, to an amount the gateway takes', () => {
    expect(LIMIT_RANGE).toEqual({
      smallest: SWARM_LIMITS.smallestLimitMicros,
      largest: SWARM_LIMITS.largestLimitMicros,
    });
    expect(parseLimit('$7.50', null)).toBe(7_500_000);
    expect(parseLimit(' 4.99 ', 5_000_000)).toBe(4_990_000);
    expect(parseLimit('1000000', null)).toBe(LIMIT_RANGE.largest);
    for (const text of ['', '5', '6', '0', '0.09', '-1', '1e1', '1.001', 'none']) {
      expect(parseLimit(text, 5_000_000), text).toBeNull();
    }
    expect(parseLimit('1000000.01', null)).toBeNull();
  });

  it('come with an amount that works as it is', () => {
    for (const kind of ['perRun', 'perDay', 'perMonth'] as const) {
      for (const current of [null, 50_000_000, 20_000_000, 5_000_000, 330_000, 110_000]) {
        const offered = (suggestedLimit(kind, current) / 1_000_000).toFixed(2);
        expect(parseLimit(offered, current), `${kind} ${current}`).toBe(suggestedLimit(kind, current));
      }
    }
    expect([suggestedLimit('perRun', null), suggestedLimit('perDay', null)]).toEqual([5_000_000, 20_000_000]);
  });

  it('are said in plain words, and an unknown use is never shown as zero', () => {
    expect([limitAmount(null), limitAmount(5_000_000)]).toEqual(['No limit', '$5.00']);
    expect(usedTodayLabel({ usedTodayMicros: 0 })).toBe('$0.00');
    expect(usedTodayLabel({ usedTodayMicros: null })).toContain('Not known yet');
  });

  it('start a new month on the clock of the reader', () => {
    expect(monthEndLabel(Date.UTC(2027, 0, 1), 'en-GB', 'Asia/Ho_Chi_Minh')).toMatch(/1 January.*7:00/);
  });

  it('start again at a time on the clock of the reader', () => {
    const midnight = Date.UTC(2026, 11, 7);
    expect(dayEndLabel(midnight, 'en-GB', 'Asia/Ho_Chi_Minh')).toMatch(/Monday.*7:00/);
    expect(dayEndLabel(midnight, 'en-GB', 'America/New_York')).toMatch(/Sunday.*19:00/);
  });
});

describe('Files of a run in words', () => {
  it('says plainly what became of a file nobody can open', () => {
    expect(fileStatus({ state: 'ready', reason: null })).toEqual({ label: 'Ready', tone: 'ok', why: null });
    expect(fileStatus({ state: 'pending', reason: null })).toMatchObject({ label: 'Being saved', why: null });
    expect(fileStatus({ state: 'deleted', reason: null })).toMatchObject({ label: 'Deleted', why: null });
    expect(fileStatus({ state: 'quarantined', reason: 'archive' })).toMatchObject({
      label: 'Held back',
      why: expect.stringContaining('ZIP'),
    });
    expect(fileStatus({ state: 'refused', reason: 'holds_secret' })).toEqual({
      label: 'Not saved',
      tone: 'warn',
      why: 'It seems to contain a password or key.',
    });
  });

  it('never shows a code, one it does not know included', () => {
    for (const state of ['quarantined', 'refused', 'lost'] as const) {
      const { why } = fileStatus({ state, reason: 'brand_new_code' });
      expect(why, state).toBeTruthy();
      expect(why, state).not.toContain('_');
    }
  });
});

describe('The files of a run', () => {
  const file = (more: Partial<SwarmFile>) => ({
    kind: 'file' as const,
    name: 'notes.txt',
    mediaType: 'text/plain',
    bytes: 100,
    ...more,
  });

  it('shows the time of a file wherever the one of the run does not hold for it', () => {
    const run = { privacy: 'standard' as const, availableUntil: 30 };
    const secret = { privacy: 'private' as const, availableUntil: 30 };
    const made = { state: 'ready' as const, direction: 'output' as const, expiresAt: 30 };
    const attached = { ...made, direction: 'input' as const };
    expect(fileUntil(made, run)).toBeNull();
    expect(fileUntil({ ...made, expiresAt: 14 }, run)).toBe(14);
    expect(fileUntil({ ...attached, expiresAt: 1 }, run)).toBe(1);
    // An upload can outlive the run, but this page cannot open it any longer than the run.
    expect(fileUntil({ ...attached, expiresAt: 90 }, run)).toBe(30);
    expect(fileUntil(attached, secret)).toBeNull();
    expect(fileUntil({ ...attached, expiresAt: 1 }, secret)).toBe(1);
    expect(fileUntil({ ...attached, state: 'deleted', expiresAt: null }, run)).toBeNull();
  });

  it('gives a file a name that is only a name, on the page and when it is saved', () => {
    expect(fileName(file({ name: 'main-patch-1.patch' }))).toBe('main-patch-1.patch');
    expect(fileName(file({ name: '../../etc/passwd' }))).toBe('__.._etc_passwd');
    expect(fileName(file({ name: '.bashrc' }))).toBe('_bashrc');
    expect(fileName(file({ name: 'invoice\u202Efdp.exe\r\n' }))).toBe('invoice_fdp.exe__');
    expect(fileName(file({ name: 'C:\\a"b<c>|?*' }))).toBe('C__a_b_c____');
    expect(fileName(file({ name: 'Báo cáo quý 3.md' }))).toBe('Báo cáo quý 3.md');
    expect(fileName(file({ name: '', kind: 'patch' }))).toBe('Code changes');
  });

  it('opens text and code changes here, and says why another file is only downloaded', () => {
    for (const mediaType of ['text/plain; charset=utf-8', 'text/html', 'application/json', 'application/ld+json']) {
      expect(whyNotOpen(file({ mediaType })), mediaType).toBeNull();
    }
    expect(whyNotOpen(file({ kind: 'patch', mediaType: 'application/octet-stream' }))).toBeNull();
    for (const mediaType of ['image/png', 'application/pdf', 'application/zip', 'application/octet-stream', '']) {
      expect(whyNotOpen(file({ mediaType })), mediaType).toContain('not text');
    }
    expect(whyNotOpen(file({ bytes: OPEN_LIMIT_BYTES }))).toBeNull();
    expect(whyNotOpen(file({ bytes: OPEN_LIMIT_BYTES + 1 }))).toContain('too large');
  });

  it('reads text only from bytes that are text', () => {
    const bytes = (...all: number[]) => new Uint8Array(all).buffer;
    expect(textOf(new TextEncoder().encode('xin chào <b>').buffer)).toBe('xin chào <b>');
    expect(textOf(bytes())).toBe('');
    expect(textOf(bytes(0x89, 0x50, 0x4e, 0x47))).toBeNull();
    expect(textOf(bytes(0x61, 0x00, 0x62))).toBeNull();
  });

  it('shows code changes as a diff, whichever way they arrive', () => {
    expect(isPatch(file({ kind: 'patch' }))).toBe(true);
    expect(isPatch(file({ name: 'fix.DIFF' }))).toBe(true);
    expect(isPatch(file({ name: 'patch-notes.md' }))).toBe(false);
  });
});

describe('What is left of a run', () => {
  type Content = SwarmRunView['content'];
  const NOW = 1_000_000;
  const left = (state: Content['state'], more: Partial<Content> = {}) => ({
    goal: 'Compare providers',
    expiresAt: NOW + 86_400_000,
    content: { state, availableUntil: null, runtimeDeletion: null, ...more } as Content,
  });

  it('counts content whose time is over as being deleted, before the gateway got to it', () => {
    expect(contentStateOf(left('available', { availableUntil: NOW + 1 }), NOW)).toBe('available');
    expect(contentStateOf(left('available', { availableUntil: NOW }), NOW)).toBe('deleting');
    expect(contentStateOf(left('collecting', { availableUntil: NOW }), NOW)).toBe('deleting');
    expect(contentStateOf(left('deleted', { availableUntil: NOW }), NOW)).toBe('deleted');
    expect(
      ['working', 'collecting', 'available', 'deleting', 'deleted'].map((state) =>
        isContentGone(left(state as Content['state']), NOW),
      ),
    ).toEqual([false, false, false, true, true]);
  });

  it('names a run whose goal was deleted for what it is', () => {
    expect(runTitle(left('available'), NOW)).toBe('Compare providers');
    expect(runTitle({ ...left('deleted'), goal: 'Deleted' }, NOW)).toBe('Run with deleted content');
  });

  it('says why content goes, also when the owner deleted it early', () => {
    const early = /or earlier when you or your agent ask for it\.$/;
    expect(whyDeleted({ privacy: 'private', state: 'completed' })).toMatch(early);
    expect(whyDeleted({ privacy: 'standard', state: 'completed' })).toMatch(early);
    expect(whyDeleted({ privacy: 'private', state: 'cancelled' })).toContain('was stopped');
  });

  it('says that attached files stay, except those of a private run', () => {
    const kept = 'Kept until their own time is over';
    expect(attachedFilesLeft({ privacy: 'standard' }, true)).toEqual(['Files you attached', kept]);
    expect(attachedFilesLeft({ privacy: 'standard' }, null)).toEqual(['Files you attached, if any', kept]);
    expect(attachedFilesLeft({ privacy: 'standard' }, false)).toBeNull();
    expect(attachedFilesLeft({ privacy: 'private' }, true)).toBeNull();
  });

  it('calls the copies of the service deleted only once it says that nothing is left', () => {
    const told = (areas: object, confirmed: boolean) =>
      left('deleted', { runtimeDeletion: { at: NOW, areas, confirmed } as Content['runtimeDeletion'] });
    expect(runtimeCopies(told({ files: { state: 'deleted', until: null } }, true), NOW).label).toBe('Deleted');

    const silent = runtimeCopies(left('deleted'), NOW);
    expect(silent.label).toBe('Not confirmed yet');
    expect(silent.detail).toContain('expires by itself on');
    expect(runtimeCopies(left('deleted'), NOW + 86_400_000).detail).toContain('expired by itself on');

    const partly = runtimeCopies(
      told(
        {
          workspace: { state: 'deleted', until: null },
          snapshots: { state: 'retained', until: NOW + 60_000 },
          files: { state: 'failed', until: null },
        },
        false,
      ),
      NOW,
    );
    expect(partly.label).toBe('Not all deleted yet');
    expect(partly.detail).toMatch(/^Still there: saved copies of the workspace \(until .+\), the files\./);
  });
});

describe('Swarm events in words', () => {
  it('keeps only the requests nobody answered', () => {
    const ask = (seq: number, requestId: string) =>
      event(seq, 'approval.requested', { text: `Do ${requestId}`, data: { requestId } });
    const events = [
      ask(1, 'a'),
      ask(2, 'b'),
      event(3, 'approval.resolved', { data: { requestId: 'a', decision: 'approved' } }),
    ];
    expect(openRequests(events)).toEqual([{ requestId: 'b', assignmentId: null, action: 'Do b', at: 2_000 }]);
  });

  it('says a state once when the run only takes over the state of its agent', () => {
    const state = (seq: number, type: 'run.state' | 'assignment.state', to: string) =>
      event(seq, type, { data: { state: to, reason: null } });
    const events = [
      state(1, 'run.state', 'planning'),
      state(2, 'assignment.state', 'running'),
      state(3, 'run.state', 'active'),
      state(4, 'run.state', 'waiting_budget'),
    ];
    expect(timelineRows(events).map(({ seq }) => seq)).toEqual([1, 2, 4]);
  });

  it('finds the last activity of one agent and the last saved progress', () => {
    const events = [
      event(1, 'activity', { assignmentId: 'one', text: 'first' }),
      event(2, 'checkpoint.saved', { assignmentId: 'one' }),
      event(3, 'activity', { assignmentId: 'one', text: 'second' }),
      event(4, 'activity', { assignmentId: 'two', text: 'other' }),
    ];
    expect(lastActivity(events, 'one')?.text).toBe('second');
    expect(lastActivity(events, 'three')).toBeNull();
    expect(lastCheckpointAt(events)).toBe(2_000);
    expect(lastCheckpointAt([])).toBeNull();
  });

  it('describes a step without codes or ids, one it does not know included', () => {
    expect(describeEvent(event(1, 'run.state', { data: { state: 'waiting_budget' } })).title).toBe(
      'Run: needs more budget',
    );
    expect(describeEvent(event(2, 'budget.cap_raised', { data: { capMicros: 7_500_000 } })).title).toBe(
      'You raised the limit to $7.50',
    );
    const saved = describeEvent(event(3, 'artifact.saved', { data: { artifactId: 'x', kind: 'patch', bytes: 2_048 } }));
    expect(saved).toMatchObject({ title: 'Saved: code changes', detail: '2.0 KB' });
    const unknown = { ...event(4, 'activity', { text: 'Something new' }), type: 'later.kind' } as unknown as SwarmEvent;
    expect(describeEvent(unknown).title).toBe('Something new');
  });
});

describe('agent text', () => {
  it('is bounded and says when it was cut', () => {
    expect(boundText('a\nb')).toEqual({ lines: ['a', 'b'], cut: false });
    const long = boundText('x\n'.repeat(TEXT_LIMITS.lines + 5));
    expect(long.lines).toHaveLength(TEXT_LIMITS.lines);
    expect(long.cut).toBe(true);
    expect(boundText('x'.repeat(TEXT_LIMITS.chars + 1)).cut).toBe(true);
  });

  it('recognises a diff only where one is', () => {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same';
    expect(diffsIn(diff)).toEqual([diff]);
    expect(diffsIn(`Fixed it.\n\`\`\`diff\n${diff}\n\`\`\`\nDone.`)).toEqual([diff]);
    expect(proseOf(`Fixed it.\n\`\`\`diff\n${diff}\n\`\`\`\nDone.`)).toBe('Fixed it.\n\nDone.');
    expect(proseOf(diff)).toBe('Shared code changes');
    expect(proseOf('--- not a diff')).toBe('--- not a diff');
    expect(diffsIn('- one point\n+ another')).toEqual([]);
    expect(diff.split('\n').map(diffLineKind)).toEqual(['file', 'file', 'file', 'hunk', 'remove', 'add', 'same']);
  });
});
