import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

export interface TestIssuer {
  issuer: string;
  /** Loopback JWKS endpoint; the adapters fetch it like a real authorization server's key set. */
  jwksUrl: string;
  sign(
    claims: { scope: string; sub?: string; client_id?: string; grant_id?: string },
    audience: string,
  ): Promise<string>;
  close(): Promise<void>;
}

/**
 * An ES256 issuer whose key set is served over real HTTP on an ephemeral loopback port, so both
 * adapters run their production token verifier (remote JWKS, exact issuer and audience).
 */
export async function startTestIssuer(issuer = 'https://as.test'): Promise<TestIssuer> {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'conformance', alg: 'ES256' }] });
  const server = createServer((req, res) => {
    if (req.url !== '/jwks.json') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(jwks);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    issuer,
    jwksUrl: `http://127.0.0.1:${port}/jwks.json`,
    sign: ({ scope, sub = 'user-1', client_id = 'client-1', grant_id }, audience) =>
      new SignJWT({ scope, client_id, ...(grant_id ? { grant_id } : {}) })
        .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', kid: 'conformance' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey),
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
