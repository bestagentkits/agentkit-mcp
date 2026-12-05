import { describe, expect, it } from 'vitest';
import {
  constantTimeEqual,
  generateWebhookSecret,
  signWebhook,
  verifyWebhook,
  WEBHOOK_SECRET_PREFIX,
} from '../../src/events/webhook-signature.js';

const NOW = 1_800_000_000;

describe('Standard Webhooks signatures', () => {
  it('generates whsec_ secrets of 32 random bytes', () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();
    expect(a.startsWith(WEBHOOK_SECRET_PREFIX)).toBe(true);
    expect(atob(a.slice(WEBHOOK_SECRET_PREFIX.length))).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  it('matches the published Standard Webhooks test vector', async () => {
    // From the Standard Webhooks specification's reference libraries.
    const secret = ['whsec_', 'MfKQ9r8GKYqrTwjU', 'PD8ILPZIo2LaLaSw'].join('');
    const body = '{"test": 2432232314}';
    expect(await signWebhook(secret, ['msg_', 'p5jXN8AQM9LW', 'M0D4loKWxJek'].join(''), 1614265330, body)).toBe(
      'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
    );
  });

  it('verifies a fresh signature and refuses tampering, staleness and missing headers', async () => {
    const secret = generateWebhookSecret();
    const body = '{"eventId":"evt_1"}';
    const signature = await signWebhook(secret, 'msg_1', NOW, body);
    const headers = { id: 'msg_1', timestamp: String(NOW), signature };
    expect(await verifyWebhook(secret, headers, body, { nowSeconds: NOW + 10 })).toEqual({ ok: true });
    expect(await verifyWebhook(secret, headers, `${body} `, { nowSeconds: NOW })).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
    expect(await verifyWebhook(secret, { ...headers, id: 'msg_2' }, body, { nowSeconds: NOW })).toMatchObject({
      ok: false,
    });
    expect(await verifyWebhook(generateWebhookSecret(), headers, body, { nowSeconds: NOW })).toMatchObject({
      ok: false,
      reason: 'invalid_signature',
    });
    // Replay window: five minutes either side by default.
    expect(await verifyWebhook(secret, headers, body, { nowSeconds: NOW + 301 })).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    });
    expect(await verifyWebhook(secret, headers, body, { nowSeconds: NOW - 301 })).toMatchObject({ ok: false });
    expect(await verifyWebhook(secret, { ...headers, signature: null }, body, { nowSeconds: NOW })).toEqual({
      ok: false,
      reason: 'missing_headers',
    });
  });

  it('accepts any of several space-separated signatures (secret rotation)', async () => {
    const secret = generateWebhookSecret();
    const body = '{}';
    const good = await signWebhook(secret, 'msg_1', NOW, body);
    const other = await signWebhook(generateWebhookSecret(), 'msg_1', NOW, body);
    expect(
      await verifyWebhook(secret, { id: 'msg_1', timestamp: String(NOW), signature: `${other} ${good}` }, body, {
        nowSeconds: NOW,
      }),
    ).toEqual({ ok: true });
  });

  it('refuses a secret that is not whsec_ with 24 to 64 bytes', async () => {
    await expect(signWebhook('not-a-secret', 'msg_1', NOW, '{}')).rejects.toThrow(TypeError);
    await expect(signWebhook(`whsec_${btoa('short')}`, 'msg_1', NOW, '{}')).rejects.toThrow(TypeError);
  });

  it('compares strings without depending on their common prefix', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
  });
});
