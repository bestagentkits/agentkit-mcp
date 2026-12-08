import { type ConsoleAssets, isConsoleAssets } from '@agentkit-mcp/core';

/**
 * The built console bundle, or undefined when this build does not include it (the generated module
 * is missing or malformed). Adapters call it only when `CONSOLE_ENABLED` is on, so a gateway built
 * without the console keeps working and answers 503 on the console pages instead.
 */
export async function loadConsoleAssets(): Promise<ConsoleAssets | undefined> {
  try {
    const module = await import('../generated/console-assets.js');
    return isConsoleAssets(module.default) ? module.default : undefined;
  } catch {
    return undefined;
  }
}
