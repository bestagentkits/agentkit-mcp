import { describe, expect, it } from 'vitest';
import { scrubUpstreamBlob } from '../../src/upstream/upstream-error.js';

const SECRET = 'synthetic-secret-value-01';
const SECRETS = [SECRET];
const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const text = (blob: string | null) =>
  new TextDecoder().decode(Uint8Array.from(atob(blob ?? ''), (c) => c.charCodeAt(0)));

describe('upstream blob scrubbing', () => {
  it('decodes, scrubs and re-encodes a textual blob', () => {
    const scrubbed = scrubUpstreamBlob(base64(`token=${SECRET}​ é`), 'application/json', SECRETS);
    expect(text(scrubbed)).toBe('token=[redacted] é');
    expect(text(scrubUpstreamBlob(base64(`a ${SECRET}`), null, SECRETS))).toBe('a [redacted]');
    expect(text(scrubUpstreamBlob(base64(`a ${SECRET}`), 'application/vnd.api+json', SECRETS))).toBe('a [redacted]');
  });

  it('removes only credentials from a text-decodable blob of another type', () => {
    expect(text(scrubUpstreamBlob(base64(`x​${SECRET}`), 'application/octet-stream', SECRETS))).toBe('x​[redacted]');
  });

  it('passes binary data and clean blobs unchanged, and drops one that is not base64', () => {
    const binary = btoa('\x89PNG\r\n\x1a\n\xff\xfe');
    expect(scrubUpstreamBlob(binary, 'image/png', SECRETS)).toBe(binary);
    expect(scrubUpstreamBlob(base64('clean text'), 'text/plain', SECRETS)).toBe(base64('clean text'));
    expect(scrubUpstreamBlob('not base64!', 'text/plain', SECRETS)).toBeNull();
    expect(scrubUpstreamBlob('abc', 'text/plain', SECRETS)).toBeNull();
  });
});
