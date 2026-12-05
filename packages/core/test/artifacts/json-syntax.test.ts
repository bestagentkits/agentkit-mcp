import { describe, expect, it } from 'vitest';
import { isJsonSyntax, JsonSyntaxValidator, MAX_JSON_DEPTH } from '../../src/artifacts/json-syntax.js';

const encode = (text: string) => new TextEncoder().encode(text);

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Fed one byte at a time, so every token is split across chunk boundaries. */
function bytewise(bytes: Uint8Array): boolean {
  const validator = new JsonSyntaxValidator();
  for (const byte of bytes) if (!validator.write(new Uint8Array([byte]))) return false;
  return validator.end();
}

const SAMPLES = [
  // Valid documents.
  '0',
  '-0',
  '12',
  '-12.5e+3',
  '1E-7',
  '0.25',
  'true',
  'false',
  'null',
  '""',
  '"a\\"b\\\\c\\/d\\b\\f\\n\\r\\t"',
  '"\\u00e9\\uD83D\\uDE00\\uDEAD"',
  '"Привет 你好 😀"',
  '[]',
  '{}',
  ' \t\r\n[ 1 , 2 ,3 ] \n',
  '{"a":1,"b":[true,false,null],"c":{"d":"e"}}',
  '[[[[[]]]]]',
  '[{"":{}}, [], "x", -1]',
  // Invalid documents.
  '',
  ' ',
  '01',
  '-',
  '1.',
  '.5',
  '1e',
  '1e+',
  '+1',
  '0x10',
  'NaN',
  'Infinity',
  'tru',
  'nul',
  'True',
  '"abc',
  '"a\tb"',
  '"\\x41"',
  '"\\u12"',
  '"\\u12G4"',
  "'a'",
  '[',
  ']',
  '[1,]',
  '[,1]',
  '[1 2]',
  '{"a"}',
  '{"a":}',
  '{"a":1,}',
  '{a:1}',
  '{"a" 1}',
  '{1:2}',
  '[1]]',
  '{"a":1}}',
  '[}',
  '{]',
  '1 2',
  '{} {}',
  '[1]x',
  'null null',
  '"a" "b"',
];

describe('streaming JSON syntax validator', () => {
  it('agrees with JSON.parse, whole and fed one byte at a time', () => {
    for (const sample of SAMPLES) {
      const expected = parses(sample);
      expect([sample, isJsonSyntax(encode(sample))]).toEqual([sample, expected]);
      expect([sample, bytewise(encode(sample))]).toEqual([sample, expected]);
    }
  });

  it('accepts a leading byte order mark, as decoding before JSON.parse would drop it', () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...encode('{"a":1}')]);
    expect(isJsonSyntax(withBom)).toBe(true);
    expect(bytewise(withBom)).toBe(true);
    expect(isJsonSyntax(new Uint8Array([0xef, 0xbb, ...encode('{}')]))).toBe(false);
  });

  it('refuses nesting deeper than its cap, keeping its memory fixed', () => {
    const deep = (depth: number) => encode(`${'['.repeat(depth)}${']'.repeat(depth)}`);
    expect(isJsonSyntax(deep(MAX_JSON_DEPTH))).toBe(true);
    expect(isJsonSyntax(deep(MAX_JSON_DEPTH + 1))).toBe(false);
  });

  it('stays invalid once invalid and checks the end of the document', () => {
    const validator = new JsonSyntaxValidator();
    expect(validator.write(encode('[1,'))).toBe(true);
    expect(validator.end()).toBe(false);
    expect(validator.write(encode('}'))).toBe(false);
    expect(validator.write(encode('2]'))).toBe(false);
    expect(validator.end()).toBe(false);
  });
});
