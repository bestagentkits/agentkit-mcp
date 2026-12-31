import type { ChangeReason } from '../../catalog/definition-change.js';
import type { CatalogTool } from '../../catalog/index.js';
import { toolError } from '../../tools/tool-results.js';

const CHANGES: Readonly<Record<ChangeReason, string>> = {
  input_changed: 'arguments that worked before may not work now',
  output_changed: 'its results may have another shape',
  hints_riskier: 'its server now declares it riskier',
  view_changed: 'its MCP Apps view changed',
};

/** What happened to the tool, in fixed words: never the new definition, which nobody has reviewed. */
function whatHappened(tool: CatalogTool): string {
  if (tool.changeReasons === null) return 'This tool is new or changed upstream';
  if (tool.changeReasons.length === 0)
    return 'The definition of this tool changed, and this account reviews every change';
  return `The definition of this tool changed: ${tool.changeReasons.map((reason) => CHANGES[reason]).join('; ')}`;
}

/** The answer for a quarantined tool the caller could otherwise discover; the rest of the server still works. */
export function quarantinedTool(tool: CatalogTool, enableUrl?: string) {
  if (tool.hold !== null) {
    return toolError(
      'tool_quarantined',
      'A manager quarantined this tool; it stays hidden until a manager approves its current definition',
    );
  }
  return toolError(
    'tool_quarantined',
    `${whatHappened(tool)}. It is not available until a person approves its current definition`,
    enableUrl
      ? `Give the user this link and ask them to switch it on there (one button), then repeat the call: ${enableUrl}`
      : 'Repeating the call does not help. Use another tool (mcp_search_tools), or go on with the work that does not need ' +
          "this one and tell the person that it waits for approval on the server's page in the gateway console.",
  );
}
