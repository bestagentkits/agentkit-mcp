import { sign } from 'node:crypto';

export const appId = '6443287';
export const clientId = 'Iv23linFU4tVrZqv8HIE';
export const endpoint = 'https://mcp.agentkit.best/webhooks/github/swarm';

/** Only static stages and HTTP status codes are safe to show in a deployment log. */
export async function verifyHostedApp(privateKey, webhookSecret, request = fetch) {
  let phase = 'signing the GitHub App request';
  let status;
  try {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const content = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 300, iss: appId })}`;
    const jwt = `${content}.${sign('RSA-SHA256', Buffer.from(content), privateKey).toString('base64url')}`;
    async function api(path, body) {
      const answer = await request(`https://api.github.com/app${path}`, {
        method: body ? 'PATCH' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
        headers: {
          authorization: `Bearer ${jwt}`,
          'user-agent': 'agentkit-mcp-release',
          accept: 'application/vnd.github+json',
          ...(body && { 'content-type': 'application/json' }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      if (!answer.ok) {
        status = answer.status;
        throw new Error();
      }
      return answer.json();
    }
    phase = 'authenticating the private key with GET /app';
    const app = await api('');
    phase = 'matching the production App ID and slug';
    if (String(app.id) !== appId || app.slug !== 'agentkit-mcp') throw new Error();
    phase = 'matching the production App client ID';
    if (app.client_id !== clientId) throw new Error();

    phase = 'reading the production webhook configuration';
    const hookPath = '/hook/config';
    const hook = await api(hookPath);
    // Only this exact, authenticated hosted App may be reconciled. An unknown response is
    // never a reason to change delivery. Preserve GitHub settings outside this integration.
    if (typeof hook.url !== 'string' || !['json', 'form'].includes(hook.content_type)) throw new Error();
    // GitHub masks the stored secret. Reapply the protected value even when the URL matches
    // so an existing App and a new gateway cannot silently disagree about the signing key.
    phase = 'configuring the production JSON webhook';
    if (!webhookSecret || webhookSecret.length < 32) throw new Error();
    await api(hookPath, { url: endpoint, content_type: 'json', insecure_ssl: '0', secret: webhookSecret });
    phase = 'verifying the saved webhook destination and format';
    const saved = await api(hookPath);
    if (saved.url !== endpoint || saved.content_type !== 'json' || String(saved.insecure_ssl) !== '0')
      throw new Error();
  } catch {
    const code = status ? ` (HTTP ${status})` : '';
    throw new Error(`Production GitHub App verification failed while ${phase}${code}.`);
  }
}
