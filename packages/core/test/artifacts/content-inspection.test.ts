import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSPECTION_CHUNK_BYTES, inspectContent, isArtifactMimeType } from '../../src/artifacts/content-inspection.js';
import { MAX_ARTIFACTS_MAX_BYTES } from '../../src/config.js';

const bytes = (...values: number[]) => new Uint8Array(values);

/** V8's collector, exposed at run time so live heap can be sampled; undefined if the runtime refuses. */
function exposeGc(): (() => void) | undefined {
  try {
    setFlagsFromString('--expose-gc');
    const gc: unknown = runInNewContext('gc');
    return typeof gc === 'function' ? (gc as () => void) : undefined;
  } catch {
    return undefined;
  }
}

/** A JSON array of about `size` bytes, mostly non-Latin-1 text (two-byte characters in V8 strings). */
function largeJson(size: number): Uint8Array {
  const item = JSON.stringify({
    id: 1,
    text: 'Привет мир 你好世界 ünïcödé Привет мир 你好世界',
    n: [1.5, -2e3, true, null],
  });
  const itemBytes = new TextEncoder().encode(item).byteLength + 1;
  return new TextEncoder().encode(`[${new Array(Math.floor((size - 2) / itemBytes)).fill(item).join(',')}]`);
}

afterEach(() => vi.restoreAllMocks());
const text = (value: string) => new TextEncoder().encode(value);

describe('content inspection', () => {
  it('refuses executables whatever the declared type', () => {
    for (const sample of [
      bytes(0x7f, 0x45, 0x4c, 0x46, 2),
      text('MZ\x90\x00'),
      bytes(0xcf, 0xfa, 0xed, 0xfe, 7),
      bytes(0xca, 0xfe, 0xba, 0xbe, 0),
      bytes(0x00, 0x61, 0x73, 0x6d, 1),
      text('dex\n035'),
      text('#!/bin/sh\nrm -rf /\n'),
    ]) {
      for (const declared of ['text/plain', 'application/octet-stream', 'image/png'] as const) {
        expect(inspectContent(sample, declared)).toEqual({ verdict: 'refuse', reason: 'executable' });
      }
    }
  });

  it('quarantines archives and containers, a declared archive type included', () => {
    const tar = new Uint8Array(512);
    tar.set(text('ustar'), 257);
    for (const sample of [
      bytes(0x50, 0x4b, 0x03, 0x04),
      bytes(0x1f, 0x8b, 8),
      text('BZh91AY'),
      bytes(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00),
      bytes(0x28, 0xb5, 0x2f, 0xfd),
      bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c),
      text('Rar!\x1a\x07\x00'),
      bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1),
      tar,
    ]) {
      expect(inspectContent(sample, 'application/zip')).toEqual({ verdict: 'quarantine', reason: 'archive' });
      expect(inspectContent(sample, 'text/plain')).toEqual({ verdict: 'quarantine', reason: 'archive' });
    }
    // A declared archive whose bytes are not one is a mismatch.
    expect(inspectContent(text('plain'), 'application/gzip')).toEqual({
      verdict: 'quarantine',
      reason: 'mime_mismatch',
    });
  });

  it('quarantines active markup, even behind a byte order mark or leading space', () => {
    for (const sample of [
      '<!DOCTYPE html><p>x',
      '﻿  <svg onload=1>',
      '<?xml version="1.0"?>',
      'note\n<script>x</script>',
    ]) {
      expect(inspectContent(text(sample), 'text/plain')).toEqual({ verdict: 'quarantine', reason: 'active_content' });
      expect(inspectContent(text(sample), 'application/octet-stream')).toEqual({
        verdict: 'quarantine',
        reason: 'active_content',
      });
    }
  });

  it('accepts bytes that match the declared type and quarantines the rest', () => {
    const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0);
    expect(inspectContent(png, 'image/png')).toEqual({ verdict: 'accept' });
    expect(inspectContent(png, 'image/jpeg')).toEqual({ verdict: 'quarantine', reason: 'mime_mismatch' });
    expect(inspectContent(text('%PDF-1.7\n'), 'application/pdf')).toEqual({ verdict: 'accept' });
    expect(inspectContent(text('a,b\n1,2\n'), 'text/csv')).toEqual({ verdict: 'accept' });
    expect(inspectContent(text('{"a":1}'), 'application/json')).toEqual({ verdict: 'accept' });
    expect(inspectContent(text('{"a":'), 'application/json')).toEqual({
      verdict: 'quarantine',
      reason: 'mime_mismatch',
    });
    expect(inspectContent(bytes(0, 1, 2, 3), 'text/plain')).toEqual({ verdict: 'quarantine', reason: 'mime_mismatch' });
    expect(inspectContent(bytes(0, 1, 2, 3), 'application/octet-stream')).toEqual({ verdict: 'accept' });
    expect(inspectContent(new Uint8Array(0), 'text/plain')).toEqual({ verdict: 'accept' });
  });

  it('knows the declarable types, which exclude active ones', () => {
    expect(isArtifactMimeType('text/plain')).toBe(true);
    for (const active of ['text/html', 'image/svg+xml', 'application/javascript', 'application/x-msdownload']) {
      expect(isArtifactMimeType(active)).toBe(false);
    }
  });

  it('checks a large JSON document in bounded memory, at the largest artifact size', () => {
    const gc = exposeGc();
    const document = largeJson(MAX_ARTIFACTS_MAX_BYTES);
    expect(document.byteLength).toBeGreaterThan(MAX_ARTIFACTS_MAX_BYTES - 1024);
    const invalid = document.slice(0, -1);
    // Live heap is sampled after a collection at every 16th decoded chunk, while the chunk's text is
    // still referenced, so a whole-file string or parsed tree would show in the peak.
    gc?.();
    const baseline = process.memoryUsage().heapUsed;
    let peak = 0;
    let longest = 0;
    let decoded = 0;
    // Patched by hand rather than spied: a spy keeps every result it returns, which is the very
    // retention this test measures.
    const decode = TextDecoder.prototype.decode;
    TextDecoder.prototype.decode = function (this: TextDecoder, ...args: Parameters<TextDecoder['decode']>) {
      const text = decode.apply(this, args);
      longest = Math.max(longest, text.length);
      if (gc && ++decoded % 16 === 0) {
        gc();
        peak = Math.max(peak, process.memoryUsage().heapUsed - baseline);
      }
      return text;
    };
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(inspectContent(document, 'application/json')).toEqual({ verdict: 'accept' });
      expect(inspectContent(invalid, 'application/json')).toEqual({ verdict: 'quarantine', reason: 'mime_mismatch' });
    } finally {
      TextDecoder.prototype.decode = decode;
    }

    // No whole-file decode and no parse: every decoded piece is one chunk at most.
    expect(parse).not.toHaveBeenCalled();
    expect(longest).toBeLessThanOrEqual(INSPECTION_CHUNK_BYTES);
    if (gc) {
      expect(decoded).toBeGreaterThan(16);
      // A whole-file decode of this document alone is about 60 MiB of two-byte string.
      expect(peak).toBeLessThan(8 * 1024 * 1024);
    }
  }, 60_000);
});
