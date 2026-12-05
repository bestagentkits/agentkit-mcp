/**
 * A streaming JSON syntax validator (RFC 8259) over UTF-8 bytes, fed in chunks. It keeps a fixed
 * amount of state whatever the input size: the current token state and one byte per open container,
 * up to a nesting cap. It builds no string and no value, so a large document costs no more memory
 * than its chunks, unlike `JSON.parse`, which holds the decoded text and the whole parsed tree.
 *
 * It checks syntax only; it does not validate UTF-8 (the caller decodes the bytes with a fatal
 * `TextDecoder` first). A leading UTF-8 byte order mark is skipped, as `TextDecoder` drops it before
 * `JSON.parse` would see the text.
 */

/** Deepest nesting of arrays and objects accepted; a deeper document is reported invalid. */
export const MAX_JSON_DEPTH = 512;

// Token states. Numeric constants rather than an enum keep the hot loop free of lookups.
const VALUE = 0; // a value is expected
const VALUE_OR_CLOSE = 1; // after `[`: a value or `]`
const KEY_OR_CLOSE = 2; // after `{`: a key or `}`
const KEY = 3; // after `,` in an object: a key
const COLON = 4;
const AFTER_VALUE = 5; // `,`, a closing bracket, or the end of the document
const STRING = 6;
const ESCAPE = 7;
const UNICODE = 8;
const LITERAL = 9;
const N_MINUS = 10; // after `-`
const N_ZERO = 11; // a leading `0`
const N_INT = 12;
const N_DOT = 13;
const N_FRAC = 14;
const N_EXP = 15; // after `e` or `E`
const N_EXP_SIGN = 16;
const N_EXP_DIGITS = 17;
const INVALID = 18;

const OBJECT = 1;
const ARRAY = 2;

const LITERALS: Record<number, readonly number[]> = {
  116: [0x74, 0x72, 0x75, 0x65], // true
  102: [0x66, 0x61, 0x6c, 0x73, 0x65], // false
  110: [0x6e, 0x75, 0x6c, 0x6c], // null
};

const isWhitespace = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isHex = (c: number) => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
/** Number states in which the number may end. */
const isNumberEnd = (state: number) =>
  state === N_ZERO || state === N_INT || state === N_FRAC || state === N_EXP_DIGITS;

export class JsonSyntaxValidator {
  private state = VALUE;
  private depth = 0;
  private readonly stack: Uint8Array;
  private stringIsKey = false;
  private literal: readonly number[] = [];
  private literalIndex = 0;
  private hexDigits = 0;
  /** Bytes of a leading byte order mark still to match, -1 once past it. */
  private bomIndex = 0;

  constructor(private readonly maxDepth: number = MAX_JSON_DEPTH) {
    this.stack = new Uint8Array(maxDepth);
  }

  /** Feed the next chunk. Returns false once the input can no longer be valid JSON. */
  write(chunk: Uint8Array): boolean {
    let state = this.state;
    if (state === INVALID) return false;
    let depth = this.depth;
    const stack = this.stack;
    let i = 0;
    while (this.bomIndex >= 0 && i < chunk.length) {
      const expected = [0xef, 0xbb, 0xbf][this.bomIndex] as number;
      if (chunk[i] !== expected) {
        // Not a byte order mark. Only a whole first byte can have been consumed when it is not one,
        // and 0xEF cannot start JSON, so a partial match is simply invalid.
        if (this.bomIndex > 0) {
          this.state = INVALID;
          return false;
        }
        this.bomIndex = -1;
        break;
      }
      i += 1;
      this.bomIndex = this.bomIndex === 2 ? -1 : this.bomIndex + 1;
    }
    for (; i < chunk.length; i++) {
      const c = chunk[i] as number;
      switch (state) {
        case STRING:
          if (c === 0x22) state = this.stringIsKey ? COLON : AFTER_VALUE;
          else if (c === 0x5c) state = ESCAPE;
          else if (c < 0x20) state = INVALID;
          break;
        case ESCAPE:
          if (c === 0x75) {
            this.hexDigits = 0;
            state = UNICODE;
          } else if (
            c === 0x22 ||
            c === 0x5c ||
            c === 0x2f ||
            c === 0x62 ||
            c === 0x66 ||
            c === 0x6e ||
            c === 0x72 ||
            c === 0x74
          ) {
            state = STRING;
          } else {
            state = INVALID;
          }
          break;
        case UNICODE:
          if (!isHex(c)) state = INVALID;
          else if (++this.hexDigits === 4) state = STRING;
          break;
        case LITERAL:
          if (c !== this.literal[this.literalIndex]) state = INVALID;
          else if (++this.literalIndex === this.literal.length) state = AFTER_VALUE;
          break;
        case VALUE_OR_CLOSE:
        case VALUE: {
          if (isWhitespace(c)) break;
          if (state === VALUE_OR_CLOSE && c === 0x5d) {
            depth -= 1;
            state = AFTER_VALUE;
            break;
          }
          if (c === 0x7b || c === 0x5b) {
            if (depth >= this.maxDepth) {
              state = INVALID;
              break;
            }
            stack[depth] = c === 0x7b ? OBJECT : ARRAY;
            depth += 1;
            state = c === 0x7b ? KEY_OR_CLOSE : VALUE_OR_CLOSE;
          } else if (c === 0x22) {
            this.stringIsKey = false;
            state = STRING;
          } else if (c === 0x2d) state = N_MINUS;
          else if (c === 0x30) state = N_ZERO;
          else if (isDigit(c)) state = N_INT;
          else {
            const literal = LITERALS[c];
            if (literal) {
              this.literal = literal;
              this.literalIndex = 1;
              state = LITERAL;
            } else {
              state = INVALID;
            }
          }
          break;
        }
        case KEY_OR_CLOSE:
        case KEY:
          if (isWhitespace(c)) break;
          if (c === 0x22) {
            this.stringIsKey = true;
            state = STRING;
          } else if (state === KEY_OR_CLOSE && c === 0x7d) {
            depth -= 1;
            state = AFTER_VALUE;
          } else {
            state = INVALID;
          }
          break;
        case COLON:
          if (isWhitespace(c)) break;
          state = c === 0x3a ? VALUE : INVALID;
          break;
        case N_MINUS:
          state = c === 0x30 ? N_ZERO : isDigit(c) ? N_INT : INVALID;
          break;
        case N_DOT:
          state = isDigit(c) ? N_FRAC : INVALID;
          break;
        case N_EXP:
          state = c === 0x2b || c === 0x2d ? N_EXP_SIGN : isDigit(c) ? N_EXP_DIGITS : INVALID;
          break;
        case N_EXP_SIGN:
          state = isDigit(c) ? N_EXP_DIGITS : INVALID;
          break;
        case N_ZERO:
        case N_INT:
        case N_FRAC:
        case N_EXP_DIGITS:
          if (isDigit(c) && state !== N_ZERO) break;
          if (c === 0x2e && (state === N_ZERO || state === N_INT)) {
            state = N_DOT;
            break;
          }
          if ((c === 0x65 || c === 0x45) && state !== N_EXP_DIGITS) {
            state = N_EXP;
            break;
          }
          // The number ended; this byte belongs to what follows it.
          state = AFTER_VALUE;
          i -= 1;
          break;
        case AFTER_VALUE:
          if (isWhitespace(c)) break;
          if (depth === 0) {
            state = INVALID;
          } else if (c === 0x2c) {
            state = stack[depth - 1] === OBJECT ? KEY : VALUE;
          } else if ((c === 0x5d && stack[depth - 1] === ARRAY) || (c === 0x7d && stack[depth - 1] === OBJECT)) {
            depth -= 1;
          } else {
            state = INVALID;
          }
          break;
      }
      if (state === INVALID) break;
    }
    this.state = state;
    this.depth = depth;
    return state !== INVALID;
  }

  /** Whether everything written forms exactly one complete JSON document. */
  end(): boolean {
    return this.depth === 0 && (this.state === AFTER_VALUE || isNumberEnd(this.state));
  }
}

/** Whether `bytes` hold one JSON document, read `chunkSize` bytes at a time. */
export function isJsonSyntax(bytes: Uint8Array, chunkSize = 64 * 1024): boolean {
  const validator = new JsonSyntaxValidator();
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    if (!validator.write(bytes.subarray(offset, offset + chunkSize))) return false;
  }
  return validator.end();
}
