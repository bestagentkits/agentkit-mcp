import type { UpstreamCredential } from '../upstream/credential.js';
import type { RestEnvironment } from './model.js';

/**
 * A key goes only to the host it was entered for (ADR 0034). Every sealed REST credential is stored
 * with the origin it was entered for, and each place that opens one compares that origin with the
 * base URL the request goes to. Nothing else decides it: moving an environment, adding one or
 * activating one changes no credential, and a move back finds the key still there.
 */

/** The origin of a base URL, or null when it does not parse. */
export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Whether two base URLs go to the same host (scheme, name and port). */
export function sameHost(a: string, b: string): boolean {
  const origin = originOf(a);
  return origin !== null && origin === originOf(b);
}

/**
 * Whether a key entered for `origins` may go to `baseUrl`. `origins` is one origin; a connection
 * credential stored before hosts were recorded lists every host it was already sent to, separated by
 * spaces. Unknown (null) is no host.
 */
export function keyFits(origins: string | null | undefined, baseUrl: string): boolean {
  const origin = originOf(baseUrl);
  return origin !== null && (origins ?? '').split(' ').includes(origin);
}

/** Whether `credential` may go to `baseUrl`. An OAuth grant names its own origin, checked apart (ADR 0044). */
export function credentialFits(
  credential: UpstreamCredential,
  origins: string | null | undefined,
  baseUrl: string,
): boolean {
  return credential.type === 'none' || credential.type === 'oauth' || keyFits(origins, baseUrl);
}

type KeyedEnvironment = Pick<RestEnvironment, 'baseUrl' | 'hasCredential' | 'keyOrigins'>;

/** Whether the key an environment names was entered for another host, so it is not sent from there. */
export function keyElsewhere(environment: KeyedEnvironment): boolean {
  return environment.keyOrigins !== undefined && !keyFits(environment.keyOrigins, environment.baseUrl);
}

/** What to say of an environment `readEnvironmentCredential` found no usable credential for. */
export function missingCredential(environment: KeyedEnvironment & Pick<RestEnvironment, 'name'>): string {
  return keyElsewhere(environment)
    ? `The stored credential was entered for another host than ${originOf(environment.baseUrl)} (environment "${environment.name}"), so it is not sent there`
    : `Environment "${environment.name}" has no stored credential`;
}

/** Whether the environment's own slot holds a credential for the host it goes to. */
export function holdsOwnKey(environment: KeyedEnvironment): boolean {
  return environment.hasCredential && !keyElsewhere(environment);
}
