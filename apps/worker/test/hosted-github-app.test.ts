import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../../scripts/lib/hosted-github-app.mjs', import.meta.url));
const { verifyHostedApp, appId, clientId, endpoint } = (await import(script)) as {
  verifyHostedApp: (key: unknown, secret: string, request: typeof fetch) => Promise<void>;
  appId: string;
  clientId: string;
  endpoint: string;
};
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const secret = 'test-only'.repeat(5);
const app = { id: Number(appId), slug: 'agentkit-mcp', client_id: clientId };
const correct = { url: endpoint, content_type: 'json', insecure_ssl: '0' };
function fixture(replies: unknown[]) {
  const calls: { method: string; url: string; body?: string }[] = [];
  const request: typeof fetch = async (url, init) => {
    if (init?.redirect !== 'error' || !new Headers(init.headers).get('authorization')?.startsWith('Bearer '))
      throw new Error();
    calls.push({
      method: init.method ?? 'GET',
      url: String(url),
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
    });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return { calls, run: () => verifyHostedApp(privateKey, secret, request) };
}
describe('protected production GitHub App', () => {
  it('aligns the protected secret even when the public settings already match', async () => {
    const existing = { ...correct, secret: '********' };
    const f = fixture([app, existing, existing, existing]);
    await f.run();
    expect(f.calls[0]).toEqual({ method: 'GET', url: 'https://api.github.com/app' });
    expect(f.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(JSON.parse(f.calls[2]?.body ?? '{}')).toEqual({ ...correct, secret });
    expect(f.calls.at(-1)).toEqual({ method: 'GET', url: 'https://api.github.com/app/hook/config' });
  });
  it('rejects a bad signing key without echoing it', async () => {
    await expect(
      verifyHostedApp(secret, secret, async () => {
        throw Error();
      }),
    ).rejects.toThrow(/^Production GitHub App verification failed while signing the GitHub App request\.$/);
  });
  it('never writes with a different App identity, invalid response or failed authentication', async () => {
    for (const replies of [
      [{ ...app, id: 0 }],
      [{ ...app, slug: 'other' }],
      [{ ...app, client_id: 'other' }],
      [app, {}],
      [app, new Response(secret, { status: 403 })],
    ]) {
      const f = fixture(replies);
      await expect(f.run()).rejects.toThrow(/verification failed/);
      expect(f.calls.every((call) => call.method === 'GET' && !call.body)).toBe(true);
    }
  });
  it('reports only the stage and HTTP status even on sensitive upstream failures', async () => {
    await expect(fixture([new Response(secret, { status: 401 })]).run()).rejects.toThrow(
      /^Production GitHub App verification failed while authenticating the private key with GET \/app \(HTTP 401\)\.$/,
    );
    await expect(fixture([app, new Error(secret)]).run()).rejects.toThrow(
      /^Production GitHub App verification failed while reading the production webhook configuration\.$/,
    );
  });
  it('corrects delivery only on the intended App, over the fixed API endpoint, and confirms by reading again', async () => {
    for (const current of [
      { ...correct, url: 'https://previous.example/hook' },
      { ...correct, content_type: 'form' },
      { ...correct, insecure_ssl: '1' },
      { ...correct, insecure_ssl: undefined },
    ]) {
      const f = fixture([app, current, correct, correct]);
      await f.run();
      expect(f.calls.map((x) => x.method)).toEqual(['GET', 'GET', 'PATCH', 'GET']);
      expect(f.calls[2]?.url).toBe('https://api.github.com/app/hook/config');
      expect(JSON.parse(f.calls[2]?.body ?? '{}')).toEqual({ ...correct, secret });
      await expect(fixture([app, current, correct, current]).run()).rejects.toThrow(/verifying the saved webhook/);
    }
  });
});
