import { describe, expect, it } from 'vitest';
import {
  type HmacCredential,
  parseProtocolCredential,
  type SigV4Credential,
} from '../../../src/apivault/protocols/credential.js';
import { amzDate, hmacBytes, signSigV4, signTemplate, toHex } from '../../../src/apivault/protocols/hmac-signing.js';

/**
 * Known vectors for the HMAC request signers (ADR 0044): RFC 4231 for HMAC itself, the AWS SigV4
 * test suite's `get-vanilla` and `get-vanilla-query-order-key-case` cases, and a template signature
 * checked against an independent computation. The AWS example keys are public documentation values,
 * assembled at run time so no secret-looking literal sits in the repository.
 */

const AWS_EXAMPLE_SECRET = ['wJalrXUtnFEMI', 'K7MDENG+bPxRfiCYEXAMPLEKEY'].join('/');
const NOW = Date.UTC(2015, 7, 30, 12, 36, 0);

function sigv4(): SigV4Credential {
  return parseProtocolCredential(
    {
      type: 'aws_sigv4',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: AWS_EXAMPLE_SECRET,
      region: 'us-east-1',
      service: 'service',
    },
    true,
  ) as SigV4Credential;
}

describe('HMAC primitives', () => {
  it('matches RFC 4231 test case 2 for SHA-256 and SHA-512', async () => {
    const key = new TextEncoder().encode('Jefe');
    const data = 'what do ya want for nothing?';
    expect(toHex(await hmacBytes(key, data, 'sha256'))).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
    expect(toHex(await hmacBytes(key, data, 'sha512'))).toBe(
      '164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737',
    );
  });
});

describe('AWS Signature Version 4', () => {
  it('formats the request date', () => {
    expect(amzDate(NOW)).toBe('20150830T123600Z');
  });

  it('signs the get-vanilla vector', async () => {
    const request = {
      url: new URL('https://example.amazonaws.com/'),
      method: 'GET',
      headers: new Headers(),
      body: null,
    };
    await signSigV4(sigv4(), request, NOW);
    expect(request.headers.get('authorization')).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
    expect(request.headers.get('x-amz-date')).toBe('20150830T123600Z');
  });

  it('signs the get-vanilla-query-order-key-case vector (sorted query)', async () => {
    const request = {
      url: new URL('https://example.amazonaws.com/?Param2=value2&Param1=value1'),
      method: 'GET',
      headers: new Headers(),
      body: null,
    };
    await signSigV4(sigv4(), request, NOW);
    expect(request.headers.get('authorization')).toContain(
      'Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500',
    );
  });

  it('changes the signature when the request is tampered with', async () => {
    const sign = async (url: string, body: string | null) => {
      const request = { url: new URL(url), method: 'POST', headers: new Headers(), body };
      await signSigV4(sigv4(), request, NOW);
      return request.headers.get('authorization');
    };
    const base = await sign('https://example.amazonaws.com/a', '{"x":1}');
    expect(await sign('https://example.amazonaws.com/b', '{"x":1}')).not.toBe(base);
    expect(await sign('https://example.amazonaws.com/a', '{"x":2}')).not.toBe(base);
  });
});

describe('template HMAC', () => {
  const credential = parseProtocolCredential(
    {
      type: 'hmac',
      secret: 'template-signing-key-0123456789',
      algorithm: 'sha256',
      encoding: 'hex',
      header: 'X-Signature',
      prefix: 'v1=',
      canonical: '{method}\n{path}\n{query}\n{timestamp}\n{body_sha256}',
      timestamp: { header: 'X-Timestamp', format: 'unix' },
      keyId: { header: 'X-Key-Id', value: 'key-1' },
    },
    true,
  ) as HmacCredential;

  it('signs the canonical string it declares, verified independently', async () => {
    const request = {
      url: new URL('https://api.rest.test/v1/items?b=2&a=1'),
      method: 'post',
      headers: new Headers(),
      body: '{"label":"x"}',
    };
    const [signature] = await signTemplate(credential, request, NOW);
    expect(request.headers.get('x-timestamp')).toBe('1440938160');
    expect(request.headers.get('x-key-id')).toBe('key-1');
    const bodyHash = toHex(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('{"label":"x"}'))),
    );
    const expected = toHex(
      await hmacBytes(
        new TextEncoder().encode('template-signing-key-0123456789'),
        `POST\n/v1/items\nb=2&a=1\n1440938160\n${bodyHash}`,
      ),
    );
    expect(signature).toBe(expected);
    expect(request.headers.get('x-signature')).toBe(`v1=${expected}`);
  });

  it('refuses unknown placeholders, an unsigned template and a missing timestamp header', () => {
    const base = { type: 'hmac', secret: 'template-signing-key-0123456789', header: 'X-Sig' };
    expect(() => parseProtocolCredential({ ...base, canonical: '{evil}' }, true)).toThrow(/unknown placeholder/);
    expect(() => parseProtocolCredential({ ...base, canonical: '{timestamp}' }, true)).toThrow(/sign the request/);
    expect(() => parseProtocolCredential({ ...base, canonical: '{method}{timestamp}' }, true)).toThrow(/timestamp/);
    expect(() => parseProtocolCredential({ ...base, canonical: '{method}', header: 'Host' }, true)).toThrow(
      /may not set/,
    );
    expect(() => parseProtocolCredential({ ...base, secret: 'short', canonical: '{method}' }, true)).toThrow(
      /16 bytes/,
    );
  });
});
