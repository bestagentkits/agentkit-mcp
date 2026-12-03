/**
 * The socket address of each request the Node server is handling, so the gateway can rate limit
 * its unauthenticated OAuth callback routes per client. A client-sent header such as
 * `CF-Connecting-IP` is never trusted here. Behind a reverse proxy every request carries the proxy's
 * address, so they share one limit; rate limit per client at the proxy as well.
 */
const addresses = new WeakMap<Request, string>();

export function rememberClientAddress(request: Request, address: string | undefined): void {
  if (address) addresses.set(request, address);
}

export function clientAddressOf(request: Request): string | undefined {
  return addresses.get(request);
}
