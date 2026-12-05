import type { GatewayConfig } from '../../config.js';

/**
 * Recognizes an upstream connection to the standalone Build with AK MCP while this gateway serves
 * the same tools through its `build_with_ak` module, so connection routes can warn about the
 * duplicate. A warning, never a refusal: the connection is the owner's reversible choice.
 */

export const BUILD_WITH_AK_MODULE_ID = 'build_with_ak';

/** Hosts of the standalone Build with AK MCP endpoint. */
export const LEGACY_BUILD_WITH_AK_HOSTS: readonly string[] = ['bwak.agentkit.best'];

/** The settings the module still needs before it is available, empty once it can serve. */
export function missingBuildWithAkSettings(config: GatewayConfig): string[] {
  return [
    ...(config.gatewayClient ? [] : ['AGENTKIT_MCP_GATEWAY_CLIENT_ID and AGENTKIT_MCP_GATEWAY_CLIENT_SECRET']),
    ...(config.buildWithAkAudience ? [] : ['BUILD_WITH_AK_AUDIENCE']),
  ];
}

/** Whether this instance serves the Build with AK tools: the module is enabled and configured. */
export function servesBuildWithAk(config: GatewayConfig): boolean {
  return config.enabledModules.includes(BUILD_WITH_AK_MODULE_ID) && missingBuildWithAkSettings(config).length === 0;
}

function parse(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * Whether `url` points at the standalone Build with AK MCP: one of its hosts, or a path below the
 * configured Build with AK API base URL. A host match alone on the API base would also catch every
 * other service on the AgentKit website, so the API base is matched by origin and path prefix.
 */
export function isLegacyBuildWithAkUrl(config: GatewayConfig, url: string): boolean {
  const target = parse(url);
  if (!target) return false;
  // Exact match on a normalized host: lowercased (the URL parser does so only for special schemes)
  // and without one trailing dot, which the parser keeps, so the fully qualified spelling
  // `bwak.agentkit.best.` matches too.
  const host = target.hostname.toLowerCase().replace(/\.$/, '');
  if (LEGACY_BUILD_WITH_AK_HOSTS.includes(host)) return true;
  const base = config.buildWithAkApiUrl ? parse(config.buildWithAkApiUrl) : undefined;
  if (!base) return false;
  const prefix = base.pathname.replace(/\/+$/, '');
  return (
    target.origin === base.origin &&
    prefix !== '' &&
    (target.pathname === prefix || target.pathname.startsWith(`${prefix}/`))
  );
}

/**
 * The warning for a connection that duplicates the module's tools, or undefined when it does not
 * (another upstream, or the module is not serving on this instance).
 */
export function duplicateBuildWithAkWarning(
  config: GatewayConfig,
  url: string,
  connectionId?: string,
): string | undefined {
  if (!servesBuildWithAk(config) || !isLegacyBuildWithAkUrl(config, url)) return undefined;
  const remove = connectionId ? `DELETE /api/v1/connections/${connectionId}` : 'DELETE /api/v1/connections/{id}';
  return (
    'This connection is the standalone Build with AK MCP, whose build_with_ak_* tools this gateway already serves ' +
    'through its build_with_ak module, so hosts see them twice under separate consents. ' +
    `Remove the connection (${remove}) or ask the operator to remove build_with_ak from MODULES.`
  );
}
