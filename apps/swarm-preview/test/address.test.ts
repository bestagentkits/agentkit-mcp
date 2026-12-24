import { describe, expect, it } from 'vitest';
import { mintLabel, parseHost } from '../src/label.js';
import { appOrigin, DOMAIN, KEY, own, RUN, setup } from './support/fakes.js';

const label = () => mintLabel(RUN, new Uint8Array(7).fill(9), KEY);

describe('the address of a preview', () => {
  it('refuses everything that does not fit, the names in use included', async () => {
    const good = await label();
    const flipped = good.slice(0, -1) + (good.endsWith('a') ? 'b' : 'a');
    const otherRun = `f${good.slice(1)}`;
    for (const host of [
      `api.${DOMAIN}`,
      `api.beta.${DOMAIN}`,
      `api.dev.${DOMAIN}`,
      `www.${DOMAIN}`,
      `${flipped}.${DOMAIN}`,
      `${otherRun}.${DOMAIN}`,
      `${good.toUpperCase()}.${DOMAIN}`,
      `x.${good}.${DOMAIN}`,
      `${good}.${DOMAIN}.`,
      `${good}.example.com`,
      `${good}.evil${DOMAIN}`,
    ]) {
      expect(await parseHost(host, DOMAIN, KEY), host).toEqual({ kind: 'refused' });
    }
    expect(await parseHost(`${good}.${DOMAIN}`, DOMAIN, 'another-'.repeat(5))).toEqual({ kind: 'refused' });
  });

  it('mints one label of 63 characters that only the same key accepts', async () => {
    const good = await label();
    expect(good).toHaveLength(63);
    expect(await parseHost(`${good}.${DOMAIN}`, DOMAIN, KEY)).toEqual({ kind: 'app', label: good, runId: RUN });
    expect(await mintLabel(RUN, new Uint8Array(7).fill(8), KEY)).not.toBe(good);
    await expect(mintLabel('nope', new Uint8Array(7), KEY)).rejects.toThrow();
    await expect(mintLabel(RUN, new Uint8Array(6), KEY)).rejects.toThrow();
    await expect(mintLabel(RUN, new Uint8Array(7), 'short')).rejects.toThrow();
  });

  it('asks the runtime nothing about an address that is not its own', async () => {
    const { handle, runtime } = setup();
    const good = await appOrigin();
    const invented = good.replace(/.\.devpocket/, (end) => (end.startsWith('a') ? 'b' : 'a') + end.slice(1));
    for (const url of [
      `${invented}/`,
      `https://api.${DOMAIN}/`,
      `https://api.beta.${DOMAIN}/`,
      good.replace('https:', 'http:'),
      `${good}:8443/`,
    ]) {
      expect((await handle(own(url))).status, url).toBe(404);
    }
    expect([runtime.checks, runtime.forwarded, runtime.exchanges]).toEqual([[], [], []]);
  });

  it('serves nothing while the domain, the key or the runtime is missing', async () => {
    for (const env of [{ PREVIEW_DOMAIN: undefined }, { PREVIEW_LABEL_KEY: 'short' }, { RUNTIME: undefined }]) {
      expect((await setup(env).handle(new Request(`https://${DOMAIN}/`))).status).toBe(404);
    }
  });

  it('says on the bare domain what it is for and where to report abuse', async () => {
    const response = await setup().handle(new Request(`https://${DOMAIN}/`));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('abuse@devpocket.app');
    const other = await setup({ PREVIEW_DOMAIN: 'previews.example' }).handle(new Request('https://previews.example/'));
    const page = await other.text();
    expect(page).toContain('mailto:abuse@previews.example');
    expect(page).not.toContain('devpocket');
    expect(response.headers.get('x-robots-tag')).toBe('noindex');
  });
});
