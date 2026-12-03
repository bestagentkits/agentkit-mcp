import { request } from 'node:http';
import { parseNodeOptions, withoutEmptyValues } from './options.js';

/**
 * Probes `/healthz` on the local server. The gateway refuses Host headers it does not serve, so the
 * probe connects to loopback but sends the host of `MCP_RESOURCE_URL`.
 */
export function probeHealth(env: Record<string, string | undefined>, timeoutMs = 4_000): Promise<boolean> {
  let port: number;
  let host: string;
  try {
    ({ port } = parseNodeOptions(env));
    const resource = withoutEmptyValues(env).MCP_RESOURCE_URL;
    host = resource ? new URL(resource).host : `127.0.0.1:${port}`;
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/healthz', method: 'GET', headers: { host }, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}
