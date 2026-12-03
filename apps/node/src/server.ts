import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { createNodeGateway } from './gateway.js';
import { createInFlightTracker } from './in-flight.js';
import { isLoopbackBind, parseNodeOptions, withoutEmptyValues } from './options.js';

/** In-flight requests get this long to finish on shutdown before their sockets are closed. */
export const SHUTDOWN_GRACE_MS = 8_000;
/**
 * After the sockets are closed, handlers still awaiting upstream I/O get this long to finish their
 * audit and state writes before the database closes. Grace plus drain stays under the 15 s
 * `stop_grace_period` in compose.yaml.
 */
export const SHUTDOWN_DRAIN_MS = 5_000;

export interface RunningServer {
  /** Base URL the server listens on, e.g. `http://127.0.0.1:8787`. */
  url: string;
  port: number;
  /**
   * Stops accepting connections, lets in-flight requests finish (bounded by {@link SHUTDOWN_GRACE_MS}
   * and {@link SHUTDOWN_DRAIN_MS}), then closes the database. Idempotent.
   */
  close(): Promise<void>;
}

export interface StartOptions {
  /** Where non-fatal startup warnings go; defaults to `console.warn` (stderr). */
  warn?: (message: string) => void;
}

type Server = ReturnType<typeof serve>;

/**
 * Builds the gateway from the environment and serves it over HTTP. Resolves once the socket is
 * listening; rejects on invalid configuration or a bind failure, leaving nothing open.
 */
export async function startNodeServer(
  env: Record<string, string | undefined>,
  startOptions: StartOptions = {},
): Promise<RunningServer> {
  const warn = startOptions.warn ?? ((message: string) => console.warn(message));
  const options = parseNodeOptions(env);
  const loopbackBind = isLoopbackBind(options.hostname);
  // parseConfig limits AUTH_MODE=disabled to a loopback MCP_RESOURCE_URL, but the Host header is
  // client-controlled: on a non-loopback socket anyone who can reach it could claim that host.
  if (!loopbackBind && withoutEmptyValues(env).AUTH_MODE?.trim() === 'disabled') {
    throw new Error(
      `AUTH_MODE=disabled requires a loopback bind address; AGENTKIT_MCP_HOST is ${options.hostname}. ` +
        'Use AUTH_MODE=optional or required, or bind to 127.0.0.1.',
    );
  }
  const gateway = await createNodeGateway(env);
  const inFlight = createInFlightTracker();
  let server: Server;
  let address: AddressInfo;
  try {
    ({ server, address } = await new Promise<{ server: Server; address: AddressInfo }>((resolve, reject) => {
      // Keep the platform Request/Response: the MCP SDK and the core build standard ones.
      const created = serve(
        {
          fetch: inFlight.track((request) => gateway.app.fetch(request)),
          port: options.port,
          hostname: options.hostname,
          overrideGlobalObjects: false,
        },
        (info) => resolve({ server: created, address: info }),
      );
      created.once('error', reject);
    }));
  } catch (error) {
    gateway.close();
    throw error;
  }
  if (!loopbackBind) {
    warn(
      `agentkit-mcp is listening on non-loopback address ${options.hostname}: other machines or containers ` +
        'that can reach this port can connect. Expected in a container that publishes the port on loopback; ' +
        'otherwise set AGENTKIT_MCP_HOST=127.0.0.1 or put a TLS reverse proxy in front.',
    );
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
        // Sockets are gone, but a handler may still be finishing upstream I/O and its audit write.
        void inFlight.idle(SHUTDOWN_DRAIN_MS).then((drained) => {
          if (!drained) warn(`agentkit-mcp closed the database with ${inFlight.count} request(s) still running`);
          try {
            gateway.close();
          } catch (closeError) {
            reject(closeError);
            return;
          }
          if (error) reject(error);
          else resolve();
        });
      });
      // Idle keep-alive sockets would otherwise hold the server open until they time out.
      if ('closeIdleConnections' in server) server.closeIdleConnections();
    });
    return closing;
  };

  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return { url: `http://${host}:${address.port}`, port: address.port, close };
}
