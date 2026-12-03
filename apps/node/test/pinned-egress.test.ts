import type { LookupAddress } from 'node:dns';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSafeFetch, SafeFetchError } from '@agentkit-mcp/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGuardedLookup, createPinnedFetch } from '../src/index.js';

type Base = NonNullable<Parameters<typeof createGuardedLookup>[1]>;

/** A resolver stub answering every hostname with fixed addresses. */
const resolvesTo =
  (...addresses: string[]): Base =>
  (_hostname, _options, callback) =>
    callback(
      null,
      addresses.map((address): LookupAddress => ({ address, family: address.includes(':') ? 6 : 4 })),
    );

function lookupOnce(base: Base, allowPrivateNetworks: boolean, all: boolean) {
  const lookup = createGuardedLookup({ allowPrivateNetworks }, base);
  return new Promise<{ error: NodeJS.ErrnoException | null; address: unknown }>((resolve) => {
    lookup('upstream.example', { all }, (error, address) => resolve({ error, address }));
  });
}

describe('createGuardedLookup', () => {
  it('passes public addresses through in both lookup shapes', async () => {
    const base = resolvesTo('93.184.216.34', '2606:4700::1111');
    expect(await lookupOnce(base, false, false)).toEqual({ error: null, address: '93.184.216.34' });
    expect((await lookupOnce(base, false, true)).address).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700::1111', family: 6 },
    ]);
  });

  it.each([['127.0.0.1'], ['10.1.2.3'], ['93.184.216.34', '192.168.0.10']])(
    'refuses a host resolving to a private address (%s)',
    async (...addresses) => {
      const { error } = await lookupOnce(resolvesTo(...addresses), false, false);
      expect(error?.code).toBe('EGRESS_BLOCKED');
      expect(error?.message).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    },
  );

  it('allows private addresses only with the private-network opt-in', async () => {
    expect((await lookupOnce(resolvesTo('127.0.0.1'), true, false)).address).toBe('127.0.0.1');
  });

  it.each(['169.254.169.254', 'fe80::1', '0.0.0.0'])('always refuses %s', async (address) => {
    expect((await lookupOnce(resolvesTo(address), true, false)).error?.code).toBe('EGRESS_BLOCKED');
  });

  it('passes resolver errors through and refuses an empty answer', async () => {
    const failing: Base = (_h, _o, callback) => callback(Object.assign(new Error('nope'), { code: 'ENOTFOUND' }), []);
    expect((await lookupOnce(failing, false, false)).error?.code).toBe('ENOTFOUND');
    expect((await lookupOnce(resolvesTo(), false, false)).error?.code).toBe('EGRESS_BLOCKED');
  });
});

describe('createPinnedFetch', () => {
  let server: Server;
  let port: number;
  beforeAll(async () => {
    server = createServer((_req, res) => res.end('reached'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('refuses at connect time a hostname that resolves to loopback', async () => {
    const pinned = createPinnedFetch({}, { lookup: resolvesTo('127.0.0.1') });
    const error = await pinned.fetch(`http://upstream.example:${port}/`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error).toMatchObject({ code: 'blocked_destination' });
    expect((error as Error).message).toContain(`http://upstream.example:${port}`);
    await pinned.close();
  });

  it('refuses the cloud metadata address even with the private-network opt-in', async () => {
    const pinned = createPinnedFetch({ allowPrivateNetworks: true }, { lookup: resolvesTo('169.254.169.254') });
    await expect(pinned.fetch('http://metadata.example/latest/meta-data/')).rejects.toMatchObject({
      code: 'blocked_destination',
    });
    await pinned.close();
  });

  it('connects to the address it checked when the policy allows it', async () => {
    const pinned = createPinnedFetch({ allowPrivateNetworks: true }, { lookup: resolvesTo('127.0.0.1') });
    const res = await pinned.fetch(`http://upstream.example:${port}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('reached');
    await pinned.close();
  });

  it.each([['127.0.0.1'], ['[::1]'], ['169.254.169.254']])(
    'refuses an IP-address host the policy refuses, which Node never sends to the lookup (%s)',
    async (host) => {
      let lookups = 0;
      const pinned = createPinnedFetch(
        {},
        {
          lookup: (...args) => {
            lookups++;
            resolvesTo('93.184.216.34')(...args);
          },
        },
      );
      await expect(pinned.fetch(`http://${host}:${port}/`)).rejects.toMatchObject({ code: 'blocked_destination' });
      await expect(pinned.fetch(new URL(`http://${host}:${port}/`))).rejects.toMatchObject({
        code: 'blocked_destination',
      });
      expect(lookups).toBe(0);
      await pinned.close();
    },
  );

  it('connects to a loopback IP-address host only with the private-network opt-in', async () => {
    const pinned = createPinnedFetch({ allowPrivateNetworks: true });
    const res = await pinned.fetch(`http://127.0.0.1:${port}/`);
    expect(await res.text()).toBe('reached');
    await pinned.close();
  });

  it('refuses a Request input instead of converting it', async () => {
    const pinned = createPinnedFetch({ allowPrivateNetworks: true });
    await expect(pinned.fetch(new Request(`http://127.0.0.1:${port}/`))).rejects.toBeInstanceOf(TypeError);
    await pinned.close();
  });

  it('closes the DNS rebinding gap behind the SSRF guard', async () => {
    // The guard's DNS check sees a public address; the connection would resolve to loopback.
    const pinned = createPinnedFetch({}, { lookup: resolvesTo('127.0.0.1') });
    const safeFetch = createSafeFetch({ resolver: async () => ['93.184.216.34'], fetch: pinned.fetch });
    await expect(safeFetch('https://rebind.example/mcp')).rejects.toMatchObject({ code: 'blocked_destination' });
    await pinned.close();
  });

  it('streams an allowed response body through the SSRF guard', async () => {
    const pinned = createPinnedFetch({ allowPrivateNetworks: true }, { lookup: resolvesTo('127.0.0.1') });
    const safeFetch = createSafeFetch({ allowPrivateNetworks: true, fetch: pinned.fetch });
    const res = await safeFetch(`http://localhost:${port}/`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('reached');
    await pinned.close();
  });
});
