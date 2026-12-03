import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { createNodeGateway } from './gateway.js';
import { parseNodeOptions } from './options.js';

/** In-flight requests get this long to finish on shutdown before their sockets are closed. */
export const SHUTDOWN_GRACE_MS = 8_000;

export interface RunningServer {
  /** Base URL the server listens on, e.g. `http://127.0.0.1:8787`. */
  url: string;
  port: number;
  /** Stops accepting connections, drains in-flight requests, then closes the database. Idempotent. */
  close(): Promise<void>;
}

type Server = ReturnType<typeof serve>;

/**
 * Builds the gateway from the environment and serves it over HTTP. Resolves once the socket is
 * listening; rejects on invalid configuration or a bind failure, leaving nothing open.
 */
export async function startNodeServer(env: Record<string, string | undefined>): Promise<RunningServer> {
  const options = parseNodeOptions(env);
  const gateway = await createNodeGateway(env);
  let server: Server;
  let address: AddressInfo;
  try {
    ({ server, address } = await new Promise<{ server: Server; address: AddressInfo }>((resolve, reject) => {
      // Keep the platform Request/Response: the MCP SDK and the core build standard ones.
      const created = serve(
        { fetch: gateway.app.fetch, port: options.port, hostname: options.hostname, overrideGlobalObjects: false },
        (info) => resolve({ server: created, address: info }),
      );
      created.once('error', reject);
    }));
  } catch (error) {
    gateway.close();
    throw error;
  }

  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if ('closeAllConnections' in server) server.closeAllConnections();
      }, SHUTDOWN_GRACE_MS);
      timer.unref();
      server.close((error) => {
        clearTimeout(timer);
        try {
          gateway.close();
        } catch (closeError) {
          reject(closeError);
          return;
        }
        if (error) reject(error);
        else resolve();
      });
      // Idle keep-alive sockets would otherwise hold the server open until they time out.
      if ('closeIdleConnections' in server) server.closeIdleConnections();
    });
    return closing;
  };

  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return { url: `http://${host}:${address.port}`, port: address.port, close };
}
