import { isAppOnlyTool, TOOL_NAME } from '../../catalog/catalog-model.js';
import { UpstreamError } from '../../upstream/upstream-error.js';

/**
 * The refresh guard of connection monitoring (ADR 0031, `GATEWAY_MONITORING_ENABLED`): a tool list
 * the upstream sent but none of whose model-visible definitions the catalog can read is a parse
 * failure, not an empty catalog. Applied, it would turn every approved tool `stale` and report them
 * removed; refused here, the refresh fails as `protocol_error` before the catalog is touched, so the
 * previous catalog stays (marked stale, retried with backoff) and the connection shows the failure.
 * App-only definitions never enter the model-visible catalog, so a readable one does not make the
 * list readable. An empty list (`tools: []`), or one holding only app-only tools, is a real answer
 * and is applied as before. The message is gateway-written and never quotes the upstream.
 */
export function assertReadableToolList(tools: readonly unknown[]): void {
  const visible = tools.filter((tool) => !isAppOnlyTool(tool));
  if (visible.length === 0) return;
  const readable = visible.some((tool) => {
    const name = (tool as { name?: unknown } | null)?.name;
    return typeof name === 'string' && TOOL_NAME.test(name);
  });
  if (!readable) {
    throw new UpstreamError(
      'protocol_error',
      `Upstream tool list could not be read: none of its ${visible.length} model-visible definitions has a valid name; the previous catalog is kept`,
    );
  }
}
