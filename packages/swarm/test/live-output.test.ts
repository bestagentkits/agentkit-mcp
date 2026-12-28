import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';
import { holdsSecret, OutputBuffer, type OutputCursor, withoutSecrets } from '../src/index.js';

const encode = (text: string) => new TextEncoder().encode(text);
const COLOUR = '\x1b[1;32m';
const REMOVED = '[secret removed]';
const KEY_WORDS = ['RSA', 'PRIVATE', 'KEY'].join(' ');

/** All that the buffer holds, over as many answers as it takes. */
function whole(buffer: OutputBuffer, now: number): string {
  const latest = buffer.read(null, now);
  const { epoch } = latest;
  // The oldest position that is still there.
  let after = latest.from;
  for (let lost = -1; after - lost > 1; ) {
    const middle = Math.floor((lost + after) / 2);
    if (buffer.read({ epoch, after: middle }, now).missed) lost = middle;
    else after = middle;
  }
  let part = buffer.read({ epoch, after }, now);
  let text = part.text;
  while (part.more) {
    part = buffer.read({ epoch, after: part.next }, now);
    expect(part.missed).toBe(false);
    text += part.text;
  }
  return text;
}

/** A buffer with a clock. Every step is a write, or a wait in milliseconds after which somebody reads. */
function printed(...steps: (string | Uint8Array | number)[]) {
  const buffer = new OutputBuffer();
  let now = 1_000;
  buffer.begin(now);
  for (const step of steps) {
    if (typeof step === 'number') {
      now += step;
      buffer.read(null, now);
    } else buffer.write(typeof step === 'string' ? encode(step) : step, now);
  }
  return { buffer, now: () => now, text: () => whole(buffer, now) };
}

/** The whole output of a command that printed this and ended. */
function finished(...steps: (string | Uint8Array | number)[]): string {
  const { buffer, now } = printed(...steps);
  buffer.finish(0, now());
  return whole(buffer, now());
}

/** Random, so that a part of it cannot be in the output by chance. Built here, because no secret belongs in a file. */
function random(length: number, characters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (n) => characters[n % characters.length]).join('');
}

const body = random(48);
const SHAPES: [string, string][] = [
  ...['p', 'o', 'u', 's', 'r'].map((kind): [string, string] => [`gh${kind}`, `gh${kind}_${body}`]),
  ['github_pat', `github_pat_${body}`],
  ['glpat', `glpat-${body}`],
  ['AKIA', `AKIA${body.slice(0, 16)}`],
  ['ASIA', `ASIA${body.slice(0, 16)}`],
  ['AIza', `AIza${body.slice(0, 35)}`],
  ...['a', 'b', 'p', 'o', 's', 'r'].map((kind): [string, string] => [`xox${kind}`, `xox${kind}-${body}`]),
  ['sk_live', `sk_live_${body}`],
  ['rk_live', `rk_live_${body}`],
  ...['ant', 'proj', 'svcacct', 'or-v1'].map((kind): [string, string] => [`sk-${kind}`, `sk-${kind}-${body}`]),
  ['sk', `sk-${body}`],
  ['npm', `npm_${body.slice(0, 36)}`],
  ['akgw', `akgw_${body}`],
  ['JWT', `eyJ${body.slice(0, 20)}.eyJ${body.slice(20, 40)}.${body.slice(30)}`],
];
const URL_SECRET = `postgres://user:${body}@db.example.invalid/app`;

function expectNothingOf(secret: string, output: string, how: string): void {
  for (let i = 0; i + 8 <= secret.length; i++) {
    if (output.includes(secret.slice(i, i + 8))) throw new Error(`a part of the secret is visible: ${how}`);
  }
}

describe('secrets', () => {
  test.each([...SHAPES, ['URL', URL_SECRET] as [string, string]])('never shows %s, however it arrives', (_, value) => {
    const line = `token=${value} end\n`;
    const expected = finished(line);
    expectNothingOf(body, expected, 'whole');
    expect(expected).toContain(REMOVED);
    expect(expected).toMatch(/ end\n$/);
    for (let at = 1; at < line.length; at++) {
      const [first, second] = [line.slice(0, at), line.slice(at)];
      expect(finished(first, second), `split at ${at}`).toBe(expected);
      expectNothingOf(body, finished(first, 999, second), `just before the release at ${at}`);
      expectNothingOf(body, finished(first, 1_000, second), `released at ${at}`);
      expect(finished(first + COLOUR + second), `coloured at ${at}`).toBe(expected);
      expect(finished(`${first}\u200b${second}`), `invisible character at ${at}`).toBe(expected);
    }
    // One character a second, with a reader after each.
    const slow = printed(...[...line].flatMap((char) => [char, 1_000]));
    expectNothingOf(body, slow.text(), 'slow');
  });

  test('covers every shape that a publication is searched for', () => {
    for (const [name, value] of SHAPES) if (name !== 'JWT') expect(withoutSecrets(value), name).toBe(REMOVED);
  });

  test('stand apart from what a cursor movement or a zero byte separates', () => {
    const value = `ghp_${body}`;
    for (const separator of ['\0', '\x1b[1C', '\x1b[5;7H', '\b']) {
      expect(finished(`word${separator}${value}\n`)).toBe(`word ${REMOVED}\n`);
    }
  });

  const value = `ghp_${body}`;
  test.each([
    ['the next line', 'line one\x1bE'],
    ['the line before', 'name\x1bM'],
    ['a restored cursor', 'name\x1b8'],
    ['a cleared screen', 'abc\x1b[2J'],
    ['a cleared line', 'abc\x1b[K'],
    ['removed characters', 'abc\x1b[3X'],
    ['another restored cursor', 'abc\x1b[u'],
    ['the end of a full-screen program', 'abc\x1b[?1049l'],
    ['a title', 'abc\x1b]0;title\x07'],
    ['a colour', 'name\x1b[0m'],
    ['a length in binary data', 'token\x10'],
    ['an invisible character', 'name\u200b'],
    ['a visible escape', '{"log":"one\\n'],
    ['an underscore', 'name_'],
    ['another secret', `${value}\x1bE`],
    ['another secret with dashes', `glpat-${random(24)}\x1bE`],
  ])('are found right after %s', (_, before) => {
    for (const [name, secret] of SHAPES) {
      const line = `${before}${secret}\x1b[Kafter end\n`;
      const expected = finished(line);
      expectNothingOf(body, expected, name);
      expect(expected, name).toContain(REMOVED);
      expect(expected, name).toMatch(/ end\n$/);
    }
    const line = `${before}${value} end\n`;
    const expected = finished(line);
    for (let at = 1; at < line.length; at++) {
      const [first, second] = [line.slice(0, at), line.slice(at)];
      expect(finished(first, second), `split at ${at}`).toBe(expected);
      expectNothingOf(body, finished(first, 1_000, second), `released at ${at}`);
    }
  });

  test('a harmless example of a JWT does not keep work from being published', () => {
    const jwt = SHAPES.find(([name]) => name === 'JWT')?.[1] ?? '';
    expect(holdsSecret(jwt)).toBe(false);
    expect(finished(jwt)).toBe(REMOVED);
  });

  test('leaves ordinary text alone', () => {
    const text = 'http://localhost:3000/@scope/pkg eyJ sk-button task-1 ssh://git@example.invalid\n\tnaïve 日本 👍\n';
    expect(finished(text)).toBe(text);
  });
});

describe('a private key', () => {
  const lines = Array.from({ length: 30 }, () => random(64));
  const mark = (edge: string) => `-----${edge} ${KEY_WORDS}-----`;
  const key = `${mark('BEGIN')}\n${lines.join('\n')}\n${mark('END')}`;

  test('is hidden wherever it is split', () => {
    const text = `before ${key} after\n`;
    for (let at = 1; at < text.length; at++) {
      const output = finished(text.slice(0, at), 1_000, text.slice(at));
      expect(output, `split at ${at}`).toMatch(/^before \n?\[secret removed\] after\n$/);
    }
  });

  test('is hidden to the end of the command when it has no end, and not beyond', () => {
    const { buffer, now } = printed(`${mark('BEGIN')}\n`);
    for (let i = 0; i < 3_000; i++) buffer.write(encode(`${lines[i % lines.length]}\n`), now());
    buffer.finish(0, now());
    expect(buffer.read(null, now()).text).toBe(REMOVED);
    buffer.begin(now());
    buffer.write(encode('next\n'), now());
    expect(buffer.read(null, now()).text).toBe(`${REMOVED}\nnext\n`);
  });

  test('is hidden when it begins at the end of a long text or stands in one line', () => {
    expect(finished(`${'x'.repeat(9_000)}${key}\n`)).toBe(`[long text left out]${REMOVED}\n`);
    expect(finished('x'.repeat(9_000), key, '\n')).toBe(`[long text left out]${REMOVED}\n`);
    expect(finished(`{"key":"${key.replaceAll('\n', '\\n')}"}\n`)).toBe(`{"key":"${REMOVED}"}\n`);
  });

  test('is hidden when its beginning came too fast to be cleaned', () => {
    const fill = encode('fill\n'.repeat(300_000));
    // The edge falls at every place around the point from which on the output is kept.
    for (const tail of [0, 40_000, 64 * 1024 - 20, 64 * 1024 + 2, 64 * 1024 + 20, 100_000]) {
      const output = finished(fill, key.slice(0, 1_000), encode(`${lines[0]}\n`.repeat(Math.ceil(tail / 65))));
      for (const line of lines) expectNothingOf(line, output, `with ${tail} after it`);
    }
    for (let at = 0; at < 40; at++) {
      const rest = `${lines[0]}\n`.repeat(1_100).slice(0, 64 * 1024 - at);
      expectNothingOf(lines[0] ?? '', finished(fill, `x ${mark('BEGIN')}${rest}`), `edge at ${at}`);
    }
  });
});

describe('text', () => {
  test('is decoded over the borders of writes, and invalid bytes are replaced', () => {
    const [first, ...rest] = encode('é 👍\n');
    expect(finished(Uint8Array.of(first ?? 0), new Uint8Array(rest))).toBe('é 👍\n');
    expect(finished(Uint8Array.of(0x61, 0xff, 0x62, 0xc3))).toBe('a\ufffdb\ufffd');
  });

  test('has no control sequences, wherever they are split', () => {
    const link = '\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x07';
    const text = `\x1b[31mred\x1b[0m ${link} \x1b(B\u202eplain\u2066 \x9b1mc1 \x1b7\x07ok\r\n`;
    for (let at = 0; at <= text.length; at++) {
      expect(finished(text.slice(0, at), text.slice(at)), `split at ${at}`).toBe('red link plain c1 ok\n');
    }
  });

  test('goes on after a sequence that never ends', () => {
    expect(finished('a \x1b]0;title\nb \x1b[12\nc\n')).toBe('a \nb \nc\n');
  });

  test('shows an unfinished word after one second, up to what may begin a secret', () => {
    const { buffer, text, now } = printed('Continue?');
    expect(text()).toBe('');
    expect(buffer.read(null, now() + 1_000).text).toBe('Continue?');
    expect(printed('see https://example.invalid', 1_000).text()).toBe('see https');
    // The end of a word may already belong to a secret that was joined to it.
    expect(printed('Loading', 1_000).text()).toBe('Loadin');
    expect(printed('Loading', 1_000, '..', 1_000).text()).toBe('Loading..');
    expect(finished('see https://example.invalid', 1_000)).toBe('see https://example.invalid');
  });

  test('shows dots while they are printed', () => {
    const { text } = printed(...Array.from({ length: 20 }, () => ['.', 500]).flat());
    expect(text().length).toBeGreaterThanOrEqual(17);
  });

  test('keeps only the last state of a line that is written again and again', () => {
    expect(finished('10%\r20%\r\x1b[K100%\r\nnext\r\r\n')).toBe('100%\nnext\n');
    expect(printed('a 10% \r', 'a 20% \r').text()).toBe('a 20% ');
    // What was read stays, so nothing before the cursor changes.
    expect(finished('a 10% ', 1, '\ra 20% ', '\ra 30% ', 1, '\ra 40%\n')).toBe('a 10% \na 30% \na 40%\n');
  });

  test('leaves out long text without a space, however it is written', () => {
    const long = random(8 * 1024 + 1);
    expect(finished(`a ${long} b\n`)).toBe('a [long text left out] b\n');
    expect(finished('a ', long.slice(0, 5_000), 10, long.slice(5_000), long, ' b\n')).toBe(
      'a [long text left out] b\n',
    );
    expect(finished(`a ${long.slice(1)} b\n`)).toBe(`a ${long.slice(1)} b\n`);
  });
});

describe('reading', () => {
  test('goes on from the cursor without a gap or a repetition', () => {
    const { buffer, now } = printed('one\n');
    const first = buffer.read(null, now());
    expect(first).toMatchObject({ from: 0, next: 4, text: 'one\n', missed: false });
    buffer.write(encode('two\n'), now());
    const second = buffer.read({ epoch: first.epoch, after: first.next }, now());
    expect(second).toMatchObject({ from: 4, next: 8, text: 'two\n', missed: false });
    // The answer was lost, so the same is asked again.
    expect(buffer.read({ epoch: first.epoch, after: first.next }, now())).toEqual(second);
    expect(buffer.read({ epoch: first.epoch, after: second.next }, now())).toMatchObject({ text: '', missed: false });
  });

  test('answers in parts, never through the middle of a character, and says what was overwritten', () => {
    const { buffer, now } = printed();
    for (let i = 0; i < 40; i++) buffer.write(encode(`${'👍'.repeat(4_000)}${i}\n`), now() + i * 1_000);
    const latest = buffer.read(null, now());
    expect(latest.text.length).toBeLessThanOrEqual(64 * 1024);
    expect(latest.text).toMatch(/39\n$/);
    expect(latest.missed).toBe(false);

    // Who lost the place goes on with the latest text, not with the next that will be overwritten.
    expect(buffer.read({ epoch: latest.epoch, after: 0 }, now())).toEqual({ ...latest, missed: true });
    expect(latest.more).toBe(false);

    const behind = latest.from - 100 * 1024;
    const part = buffer.read({ epoch: latest.epoch, after: behind }, now());
    expect(part).toMatchObject({ missed: false, more: true });
    expect(part.text.length).toBeLessThanOrEqual(64 * 1024);
    const all = whole(buffer, now());
    expect(all.length).toBeGreaterThan(200 * 1024);
    expect(all.length).toBeLessThanOrEqual(256 * 1024);
    expect(encode(all).includes(0xef)).toBe(false);
    expect(all).toMatch(/39\n$/);
  });

  test.each([80, 100, 200, 1_000])('shows the newest line after a gap at %i KB a second', (rate) => {
    const buffer = new OutputBuffer();
    buffer.begin(0);
    let cursor: OutputCursor | null = null;
    let gaps = 0;
    for (let second = 1; second <= 60; second++) {
      for (let i = 1; i <= 40; i++) {
        const text = `${'words of output\n'.repeat(rate * 1.6)}line ${second}.${i}\n`;
        buffer.write(encode(text), second * 1_000 - 1_000 + i * 25);
      }
      const answer = buffer.read(cursor, second * 1_000);
      if (answer.missed) {
        gaps += 1;
        expect(answer.text.endsWith(`line ${second}.40\n`), `in second ${second}`).toBe(true);
        expect(answer.more).toBe(false);
      }
      cursor = { epoch: answer.epoch, after: answer.next };
    }
    expect(gaps).toBeGreaterThan(0);
  });

  test('begins again for a cursor of another life or one that cannot be', () => {
    const { buffer, now } = printed('one\n');
    const { epoch } = buffer.read(null, now());
    for (const cursor of [
      { epoch: 'other', after: 4 },
      { epoch, after: 5 },
      { epoch, after: -1 },
      { epoch, after: Number.NaN },
    ]) {
      expect(buffer.read(cursor, now())).toMatchObject({ from: 0, text: 'one\n', missed: true });
    }
  });

  test('tells silence, the end of a command and its result apart', () => {
    const buffer = new OutputBuffer();
    expect(buffer.read(null, 5).command).toBeNull();
    buffer.begin(10);
    expect(buffer.read(null, 15).command).toEqual({
      number: 1,
      startedAt: 10,
      lastOutputAt: null,
      endedAt: null,
      exitCode: null,
    });
    // Counts although it is not shown yet.
    buffer.write(encode('x'), 20);
    buffer.finish(3, 30);
    expect(buffer.read(null, 35).command).toMatchObject({ lastOutputAt: 20, endedAt: 30, exitCode: 3 });
    buffer.begin(40);
    expect(buffer.read(null, 45)).toMatchObject({ text: 'x\n', command: { number: 2, endedAt: null } });
  });

  test('goes on with the stored end in a new epoch', () => {
    const { buffer, now } = printed('first\n', 'word \n'.repeat(10_000));
    buffer.finish(0, now());
    const stored = structuredClone(buffer.toStore());
    expect(stored.text.length).toBeLessThanOrEqual(32 * 1024);
    const next = new OutputBuffer(stored);
    const old = buffer.read(null, now());
    const answer = next.read({ epoch: old.epoch, after: old.next }, now());
    expect(answer).toMatchObject({ from: 0, text: stored.text, missed: true, command: old.command });
    expect(answer.epoch).not.toBe(old.epoch);
    next.begin(now());
    expect(next.read(null, now()).command?.number).toBe(2);
  });
});

describe('a command that prints without end', () => {
  test('is cleaned only as far as the allowance goes, and its last lines are always there', () => {
    const { buffer, now, text } = printed();
    const chunk = encode('all work and no play\n'.repeat(3_000));
    const started = performance.now();
    for (let i = 0; i < 1_600; i++) buffer.write(chunk, now());
    // 100 MB. Cleaning all of it would take many times as long.
    expect(performance.now() - started).toBeLessThan(5_000);
    buffer.write(encode('Tests: 5 passed\n'), now());
    const { epoch, next } = buffer.read(null, now());
    expect(text()).toContain('[some output left out]\n');
    expect(text()).toMatch(/all work and no play\nTests: 5 passed\n$/);
    expect(next).toBeLessThan(2 * 1024 * 1024);
    // Later it keeps up again.
    buffer.write(encode('done\n'), now() + 10_000);
    expect(buffer.read({ epoch, after: next }, now() + 10_000)).toMatchObject({ text: 'done\n', missed: false });
  });

  test.each([
    ['a progress line', `${'\r 42% of a very long download'.repeat(2_000)}\n`],
    ['a progress line without an end', '\r 42% of a very long download'.repeat(2_000)],
    ['hardly any visible text', `${'\x1b[m'.repeat(20_000)}some visible words `],
    ['hardly any visible text in one word', `${'\x1b[m'.repeat(20_000)}some-visible-word`],
    ['characters of two places', `${'\r 42% 下载下载下载下载下载'.repeat(1_500)}\n`],
  ])('does not keep what it dropped in memory, with %s', { timeout: 60_000 }, (_, text) => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    const heap = () => {
      collect();
      return getHeapStatistics().used_heap_size;
    };
    const { buffer, now } = printed();
    const chunk = encode(text);
    const before = heap();
    for (let i = 0; i < 500; i++) buffer.write(chunk, now() + i * 2_000);
    // About 30 MB were cleaned.
    expect(heap() - before).toBeLessThan(4 * 1024 * 1024);
    expect(buffer.read(null, now() + 1_000_000).text).not.toBe('');
  });

  test('loses nothing when it was only behind for a moment', () => {
    const line = `${random(31)}\n`;
    const output = finished(line.repeat(32_000), line.repeat(1_000), 'end\n');
    expect(output).not.toContain('left out');
    expect(output).toMatch(new RegExp(`${line}end\n$`));
  });

  // Each cut processes a fresh large stream. Give each case its own test and report only the offset.
  const value = `ghp_${body}`;
  test.each(Array.from({ length: value.length }, (_, at) => at))(
    'does not show the rest of a word whose beginning was left out at offset %i',
    (at) => {
      const end = `${value}\n`.slice(at).padEnd(64 * 1024, ' .');
      const output = finished(encode('fill\n'.repeat(300_000)), `${value.slice(0, at)}${end}`);
      expect(output).toContain('left out');
      expectNothingOf(body, output, `cut at ${at}`);
    },
  );

  test.each([
    ['nearly a JWT', 'eyJ-'],
    ['nearly a JWT with dots', 'eyJ.'],
    ['nearly a password in a URL', '://a:'],
    ['nearly a URL', '://'],
    ['dashes', '-'],
    ['nearly a key', '-----BEGIN '],
    ['nearly the last line of a key', 'KEY-----'],
    ['many words of a key', '-----BEGIN A A A A A A A A A A A A A A '],
    ['the start of a token', 'ghp_'],
    ['the start of another token', 'sk-'],
    ['words of other letters', 'é下 '],
    ['carriage returns', 'a\r'],
    ['unfinished sequences', '\x1b['],
    ['an open title', '\x1b]'],
    ['no space', 'x'],
    ['spaces', ' '],
  ])('cannot make the work long with %s', (_, unit) => {
    for (const size of [1, 7_000, 64 * 1024]) {
      const chunk = encode(unit.repeat(Math.ceil(size / unit.length)));
      const { buffer, now } = printed();
      const started = performance.now();
      for (let sent = 0; sent < 2 * 1024 * 1024 && sent / chunk.byteLength < 50_000; sent += chunk.byteLength) {
        buffer.write(chunk, now());
      }
      buffer.finish(0, now());
      expect(performance.now() - started, `in parts of ${chunk.byteLength}`).toBeLessThan(3_000);
    }
  });
});
