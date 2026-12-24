import { withoutSecrets } from './secrets.js';

/** All sizes of text are in characters, as JavaScript counts them. */
const BUFFER_CHARS = 256 * 1024;
const ANSWER_CHARS = 64 * 1024;
const STORED_CHARS = 32 * 1024;
const PIECE_CHARS = 16 * 1024;

/** Longer text without a space is left out, and a longer line is not held back any more. */
const HELD_CHARS = 8 * 1024;
/** How long an unfinished word is held back, so that a secret in several parts is seen whole. */
const HOLD_MS = 1_000;
/** No real first or last line of a private key is longer. */
const MARK_CHARS = 100;

/**
 * Cleaning costs far more than reading, and a command can print faster than it can be cleaned. So a command
 * has this much at once and per second; of what comes faster only the end is cleaned.
 */
const ALLOWANCE_BYTES = 1024 * 1024;
const ALLOWANCE_PER_SECOND = 64 * 1024;
/** What one write costs, however short it is. */
const WRITE_COST = 64;
/** At least this much of the end is kept, and at most twice as much. */
const TAIL_BYTES = 64 * 1024;

const SECRET = '[secret removed]';
const LONG = '[long text left out]';
const SKIPPED = '[some output left out]\n';

const KEY_MARK = /-----(BEGIN|END) (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_BEGIN = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END = /-----END (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/;
const BEGIN = '-----BEGIN';

/** How the shapes in `secrets.ts` begin, and a JWT. A word is shown early only up to such a beginning. */
const WORD_STARTS = [
  ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_', 'glpat-', 'AKIA', 'ASIA', 'AIza', 'npm_', 'akgw_'],
  ...['xoxa-', 'xoxb-', 'xoxp-', 'xoxo-', 'xoxs-', 'xoxr-', 'sk_live_', 'rk_live_', 'sk-', 'eyJ'],
];
/** Matches the start, also when the text ends in the middle of it. */
const cut = (start: string) => [...start].reduceRight((rest, char) => (rest ? `${char}(?:${rest}|$)` : char), '');
const START = new RegExp(`\\b(?:${WORD_STARTS.map(cut).join('|')})|${cut('://')}|${cut(BEGIN)}`);

/** Controls and invisible characters, which could also hide a secret from the patterns. */
const CONTROL = /(?![\n\r\t])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** The ends of sequences that move the cursor. Text after them stands apart from the text before. */
const MOVES = 'ABCDEFGHade`f';

export interface OutputCommand {
  /** Counts the commands of a workspace. After a restart in the middle of a command its number comes again. */
  number: number;
  startedAt: number;
  /** When it last printed anything, also if that is not shown. */
  lastOutputAt: number | null;
  endedAt: number | null;
  /** Null also after the end when it is not known. */
  exitCode: number | null;
}

export interface OutputCursor {
  epoch: string;
  after: number;
}

/** A part of what the commands of a workspace printed, without control sequences and known secrets. */
export interface LiveOutput {
  /** Another value than before means that the earlier text is gone and positions start again. */
  epoch: string;
  /** The position of `text`, and the cursor for the next read. */
  from: number;
  next: number;
  /** Plain text, never HTML. An unusual secret may still be in it. */
  text: string;
  /** Text after the cursor was lost before it was read. The answer then begins again near the latest text. */
  missed: boolean;
  /** There is more after `next` already. */
  more: boolean;
  /** The latest command. It never says what was run. */
  command: OutputCommand | null;
}

/** What stays when the object that holds the buffer is evicted. */
export interface StoredOutput {
  text: string;
  command: OutputCommand | null;
}

/**
 * The latest output of a workspace. Only cleaned text gets in, so no reader can see anything else and positions
 * stay valid. Memory and work are bounded whatever a command prints.
 */
export class OutputBuffer {
  private readonly epoch = crypto.randomUUID();
  private readonly pieces: string[] = [];
  private start = 0;
  private end = 0;
  private command: OutputCommand | null;
  private cleaner = new OutputCleaner();

  constructor(stored: StoredOutput = { text: '', command: null }) {
    this.append(stored.text);
    this.command = stored.command;
  }

  begin(now: number): void {
    if (this.end > 0 && !this.pieces.at(-1)?.endsWith('\n')) this.append('\n');
    this.cleaner = new OutputCleaner();
    const number = (this.command?.number ?? 0) + 1;
    this.command = { number, startedAt: now, lastOutputAt: null, endedAt: null, exitCode: null };
  }

  write(bytes: Uint8Array, now: number): void {
    if (this.command) this.command.lastOutputAt = now;
    this.append(this.cleaner.write(bytes, now));
  }

  finish(exitCode: number | null, now: number): void {
    this.append(this.cleaner.finish(now));
    if (this.command) Object.assign(this.command, { endedAt: now, exitCode });
  }

  /**
   * Without a cursor, or when the text at the cursor is gone, it answers with the latest text. The oldest would be
   * overwritten next, and who fell behind once would lose text again and again and never see the newest.
   */
  read(cursor: OutputCursor | null, now: number): LiveOutput {
    this.append(this.cleaner.release(now));
    const text = this.pieces.join('');
    const known = cursor?.epoch === this.epoch && cursor.after >= this.start && cursor.after <= this.end;
    let from = known ? cursor.after : Math.max(this.start, this.end - ANSWER_CHARS);
    if (isSecondHalf(text, from - this.start)) from += 1;
    let next = Math.min(this.end, from + ANSWER_CHARS);
    if (isSecondHalf(text, next - this.start)) next -= 1;
    return {
      epoch: this.epoch,
      from,
      next,
      text: text.slice(from - this.start, next - this.start),
      missed: cursor !== null && !known,
      more: next < this.end,
      command: this.command && { ...this.command },
    };
  }

  toStore(): StoredOutput {
    const text = this.pieces.join('');
    const from = Math.max(0, text.length - STORED_CHARS);
    return { text: text.slice(isSecondHalf(text, from) ? from + 1 : from), command: this.command };
  }

  private append(shown: string): void {
    const text = copyOf(shown);
    for (let i = 0; i < text.length; i += PIECE_CHARS) {
      const piece = text.slice(i, i + PIECE_CHARS);
      const last = this.pieces.at(-1);
      if (last !== undefined && last.length + piece.length <= PIECE_CHARS) {
        this.pieces[this.pieces.length - 1] = last + piece;
      } else this.pieces.push(piece);
    }
    this.end += text.length;
    while (this.end - this.start > BUFFER_CHARS) this.start += this.pieces.shift()?.length ?? 0;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/**
 * The same text in memory of its own. A part of a string can keep the whole string in memory, so without this a
 * few kept words of every write would keep everything the command ever printed.
 */
function copyOf(text: string): string {
  return text && decoder.decode(encoder.encode(text));
}

/** Whether a cut here would go through a character that takes two places. */
function isSecondHalf(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  return code >= 0xdc00 && code <= 0xdfff;
}

/** The end of the output that came too fast. */
interface Skipped {
  tail: Uint8Array;
  used: number;
  /** Whether anything before `tail` was dropped, and if so how that ended. */
  lost: boolean;
  inKey: boolean;
  carry: string;
}

/**
 * Cleans the output of one command. In this order: UTF-8, control sequences, secrets, and last the lines that a
 * carriage return replaces. Each step sees only what the one before it left, or a secret could slip through.
 */
class OutputCleaner {
  private decoder = new TextDecoder();
  private sequence: 'none' | 'escape' | 'csi' | 'string' = 'none';
  /** The unfinished word, or what is needed to recognise the edge of a private key. */
  private held = '';
  private heldSince = 0;
  /** The last character already shown of the unfinished word. */
  private before = '';
  private inKey = false;
  private inLongText = false;
  /** The cleaned beginning of a line that a carriage return may still replace. */
  private line = '';
  private lineShown = false;
  private returned = false;
  /** How much text `held` and `line` may keep in memory besides their own. */
  private uncopied = 0;
  private allowance = ALLOWANCE_BYTES;
  private countedAt = 0;
  private skipped: Skipped | null = null;
  private out = '';

  write(bytes: Uint8Array, now: number): string {
    const passed = Math.max(0, now - this.countedAt);
    this.countedAt = now;
    this.allowance = Math.min(ALLOWANCE_BYTES, this.allowance + (passed / 1000) * ALLOWANCE_PER_SECOND);
    // What is held is looked at again with every write.
    const cost = bytes.byteLength + this.held.length + WRITE_COST;
    if (cost + (this.skipped?.used ?? 0) > this.allowance) this.skip(bytes);
    else {
      this.catchUp(now);
      this.allowance -= cost;
      this.take(bytes, now);
    }
    return this.drain();
  }

  /** What a reader may see now although its line, or even its word, is not finished. */
  release(now: number): string {
    this.catchUp(now);
    if (this.held && !this.inKey && !this.inLongText && now - this.heldSince >= HOLD_MS) {
      const start = (this.before + this.held).search(START);
      const safe = start < 0 ? this.held.length : Math.max(0, start - this.before.length);
      if (safe > 0) {
        this.push(this.held.slice(0, safe));
        this.before = this.held.charAt(safe - 1);
        this.held = this.held.slice(safe);
      }
    }
    this.showLine();
    return this.drain();
  }

  finish(now: number): string {
    this.catchUp(now);
    this.clean(this.withoutControls(this.decoder.decode()), now);
    if (!this.inKey && !this.inLongText) this.push(cleanWords(this.held));
    this.held = '';
    this.showLine();
    return this.drain();
  }

  private drain(): string {
    const { out } = this;
    this.out = '';
    return out;
  }

  private take(bytes: Uint8Array, now: number): void {
    this.uncopied += bytes.byteLength + this.held.length;
    this.clean(this.withoutControls(this.decoder.decode(bytes, { stream: true })), now);
    // Not with every write, because many short ones may add to the same line.
    if (this.uncopied < TAIL_BYTES) return;
    this.held = copyOf(this.held);
    this.line = copyOf(this.line);
    this.uncopied = 0;
  }

  private skip(bytes: Uint8Array): void {
    this.skipped ??= {
      tail: new Uint8Array(2 * TAIL_BYTES),
      used: 0,
      lost: false,
      inKey: this.inKey,
      carry: this.held.slice(-MARK_CHARS),
    };
    const { skipped } = this;
    const { tail } = skipped;
    const end = bytes.subarray(-TAIL_BYTES);
    if (end.byteLength < bytes.byteLength) {
      lose(skipped, tail.subarray(0, skipped.used));
      lose(skipped, bytes.subarray(0, -TAIL_BYTES));
      skipped.used = 0;
    } else if (skipped.used + end.byteLength > tail.byteLength) {
      const dropped = skipped.used - TAIL_BYTES;
      lose(skipped, tail.subarray(0, dropped));
      tail.copyWithin(0, dropped, skipped.used);
      skipped.used = TAIL_BYTES;
    }
    tail.set(end, skipped.used);
    skipped.used += end.byteLength;
  }

  private catchUp(now: number): void {
    const { skipped } = this;
    if (!skipped) return;
    this.skipped = null;
    this.allowance = Math.max(0, this.allowance - skipped.used);
    if (skipped.lost) {
      const { carry, inKey } = skipped;
      if (this.line || this.lineShown) this.push('\n');
      this.push(SKIPPED);
      this.decoder = new TextDecoder();
      this.sequence = 'none';
      this.before = '';
      this.inKey = inKey;
      // The first word may be the rest of a secret, so it is treated like the end of a long text.
      const open = inKey ? 0 : openMark(carry);
      this.inLongText = !inKey && open === carry.length;
      this.held = this.inLongText ? carry.slice(-BEGIN.length) : carry.slice(open);
    }
    this.take(skipped.tail.subarray(0, skipped.used), now);
  }

  /** Removes control sequences, also those that go over several writes. */
  private withoutControls(text: string): string {
    let clean = '';
    let i = 0;
    while (i < text.length) {
      if (this.sequence === 'none') {
        CONTROL.lastIndex = i;
        const found = CONTROL.exec(text);
        if (!found) return clean + text.slice(i);
        clean += text.slice(i, found.index) + this.control(found[0]);
        i = found.index + found[0].length;
        continue;
      }
      const char = text.charAt(i);
      if (this.sequence === 'string') {
        // A line end also ends it, or one stray sequence would hide the rest of the output.
        if (char === '\n') this.sequence = 'none';
        else {
          if (char === '\x1b') this.sequence = 'escape';
          else if ('\x07\x18\x1a\x9c'.includes(char)) this.sequence = 'none';
          i += 1;
        }
      } else if (char < ' ' || char > '~') {
        // Not a part of any sequence, so it is looked at again as text.
        this.sequence = 'none';
      } else {
        i += 1;
        if (this.sequence === 'csi') {
          if (char < '@') continue;
          if (MOVES.includes(char)) clean += ' ';
          this.sequence = 'none';
        } else if (char === '[') this.sequence = 'csi';
        else if (']PX^_'.includes(char)) this.sequence = 'string';
        else if (char >= '0') this.sequence = 'none';
      }
    }
    return clean;
  }

  /** What stands for a control character outside a sequence. */
  private control(char: string): string {
    if (char === '\x1b') this.sequence = 'escape';
    else if (char === '\x9b') this.sequence = 'csi';
    else if ('\x90\x98\x9d\x9e\x9f'.includes(char)) this.sequence = 'string';
    else if ('\x00\b\x1c\x1d\x1e\x1f'.includes(char)) return ' ';
    else if ('\v\f\x84\x85'.includes(char)) return '\n';
    return '';
  }

  /** Passes on whole words without secrets and holds back the last one. */
  private clean(text: string, now: number): void {
    if (!this.held) this.heldSince = now;
    let pending = this.held + text;
    while (true) {
      if (this.inKey) {
        const end = KEY_END.exec(pending);
        if (!end) {
          this.held = pending.slice(-MARK_CHARS);
          return;
        }
        pending = pending.slice(end.index + end[0].length);
        this.inKey = false;
      }
      if (this.inLongText) {
        const space = pending.search(/\s/);
        if (space < 0) {
          this.held = pending.slice(-BEGIN.length);
          return;
        }
        // A private key may begin right at the end of the long text.
        pending = (pending.slice(0, space).endsWith(BEGIN) ? BEGIN : '') + pending.slice(space);
        this.inLongText = false;
      }
      const begin = KEY_BEGIN.exec(pending);
      if (!begin) break;
      this.push(cleanWords(pending.slice(0, begin.index)) + SECRET);
      pending = pending.slice(begin.index + begin[0].length);
      this.inKey = true;
      this.before = '';
      this.heldSince = now;
    }
    const lastWord = pending.search(/\s\S*$/) + 1;
    const ready = Math.min(lastWord, openMark(pending));
    if (ready > 0) {
      this.push(cleanWords(pending.slice(0, ready)));
      this.before = '';
      this.heldSince = now;
    }
    this.held = pending.slice(ready);
    if (this.held.length > HELD_CHARS) {
      this.push(LONG);
      this.inLongText = true;
      this.held = this.held.slice(-BEGIN.length);
    }
  }

  /** Of a line that carriage returns write again and again, only the last state before each reading stays. */
  private push(text: string): void {
    if (!this.returned && !text.includes('\r')) {
      const end = text.lastIndexOf('\n') + 1;
      if (end > 0) this.endLine(text.slice(0, end));
      this.line += text.slice(end);
    } else {
      for (const part of text.match(/\r|\n|[^\r\n]+/g) ?? []) {
        if (part === '\r') {
          this.returned = true;
          continue;
        }
        if (part === '\n') this.endLine(part);
        else {
          if (this.returned) {
            this.line = '';
            // What was shown cannot be taken back, so the new state gets its own line.
            if (this.lineShown) this.endLine('\n');
          }
          this.line += part;
        }
        this.returned = false;
      }
    }
    if (this.line.length > HELD_CHARS) this.showLine();
  }

  private endLine(rest: string): void {
    this.out += this.line + rest;
    this.line = '';
    this.lineShown = false;
  }

  private showLine(): void {
    if (!this.line) return;
    this.out += this.line;
    this.line = '';
    this.lineShown = true;
  }
}

/** Drops output unseen, except whether a private key begins or ends in it. */
function lose(skipped: Skipped, bytes: Uint8Array): void {
  if (bytes.byteLength === 0) return;
  skipped.lost = true;
  const text = skipped.carry + new TextDecoder().decode(bytes);
  if (text.includes('PRIVATE KEY')) {
    for (const [, edge] of text.matchAll(KEY_MARK)) skipped.inKey = edge === 'BEGIN';
  }
  skipped.carry = text.slice(-MARK_CHARS);
}

/** Where the text ends in what may become the first line of a private key, which has spaces in it. */
function openMark(text: string): number {
  const at = text.lastIndexOf(`${BEGIN} `);
  const isOpen = at >= 0 && text.length - at <= MARK_CHARS && /^-----BEGIN [A-Z ]*-{0,5}$/.test(text.slice(at));
  return isOpen ? at : text.length;
}

/** The shapes besides those in `secrets.ts` are only for live output: a publication may hold a harmless example. */
function cleanWords(text: string): string {
  const isLong = text.length > HELD_CHARS;
  const short = isLong ? text.replace(/\S+/g, (word) => (word.length > HELD_CHARS ? LONG : word)) : text;
  // A password in a URL.
  const urls = short.includes('://') ? short.replace(/(:\/\/[^\s/:]*:)[^\s/]*@/g, `$1${SECRET}@`) : short;
  const rest = withoutSecrets(urls);
  return rest.includes('eyJ') ? rest.replace(/[\w.-]+/g, withoutJwt) : rest;
}

/** By hand, because a pattern for it takes far too long on text that nearly matches. */
function withoutJwt(run: string): string {
  for (let at = run.indexOf('eyJ'); at >= 0; at = run.indexOf('eyJ', at + 1)) {
    if (at > 0 && /\w/.test(run.charAt(at - 1))) continue;
    const dot = run.indexOf('.', at);
    if (dot < 0 || run.length - dot <= 10) return run;
    if (dot - at >= 10) return run.slice(0, at) + SECRET;
  }
  return run;
}
