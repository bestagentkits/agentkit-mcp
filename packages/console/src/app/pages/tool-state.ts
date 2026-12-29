import type { ProfileView, ToolDetail } from '@agentkit-mcp/core/console-api';

/** Whether a tool's current definition still waits for a person's approval. */
export const toolNeedsReview = (tool: Pick<ToolDetail, 'approvedFingerprint' | 'fingerprint' | 'state'>) =>
  tool.state !== 'stale' && tool.approvedFingerprint !== tool.fingerprint;

/** What a pin button can do for a tool, given the effective profile. */
export function pinState(profile: ProfileView | undefined, ref: string): { pinned: boolean; blocked: string | null } {
  if (!profile) return { pinned: false, blocked: 'The exposure profile could not be read' };
  const pinned = profile.pinned.includes(ref);
  if (pinned) return { pinned, blocked: null };
  if (profile.pinned.length >= profile.hybridLimit) {
    return { pinned, blocked: `The hybrid limit (${profile.hybridLimit}) is reached; unpin a tool or raise the limit` };
  }
  return { pinned, blocked: null };
}

/**
 * Why a tool is held back, in words: a manager's quarantine of the tool or its connection, the MCP
 * Apps metadata the catalog now keeps (a view link, or the visibility alone of a model-only tool that
 * links no view), with nothing else changed, or a definition change.
 */
export function holdReason(
  tool: Pick<ToolDetail, 'hold' | 'approvedFingerprint'> & Partial<Pick<ToolDetail, 'viewLinkChanged' | 'view'>>,
): string {
  if (tool.hold === 'tool') return 'quarantined by a manager';
  if (tool.hold === 'connection') return 'quarantined with its connection';
  if (tool.viewLinkChanged) {
    return tool.view?.resourceUri
      ? 'MCP Apps view link added since approval'
      : 'MCP Apps model-only visibility added since approval';
  }
  return tool.approvedFingerprint ? 'changed since approval' : 'definition not approved';
}

const CHANGES: Record<NonNullable<ToolDetail['changeReasons']>[number], string> = {
  input_changed: 'calls that worked before may be refused',
  output_changed: 'results may have another shape',
  hints_riskier: 'the server now declares it riskier',
  view_changed: 'its MCP Apps view changed',
};

/** What the gateway found when it compared a changed definition with the approved one. */
export function changeSummary(tool: Pick<ToolDetail, 'changeReasons'>): string {
  if (!tool.changeReasons) return '';
  if (tool.changeReasons.length === 0) {
    return 'By its schemas the change is compatible: calls that worked before still fit. In Automatic mode the tool would have kept running. ';
  }
  return `What changed: ${tool.changeReasons.map((reason) => CHANGES[reason]).join('; ')}. `;
}

/** Names of the listed tools that wait for approval only because the catalog now keeps their view link. */
export function viewLinkHolds(tools: ReadonlyArray<Pick<ToolDetail, 'name' | 'state' | 'viewLinkChanged'>>): string[] {
  return tools.filter((tool) => tool.state === 'quarantined' && tool.viewLinkChanged).map((tool) => tool.name);
}

/** How a tool's catalogued MCP Apps metadata reads: its upstream view URI, or a model-only visibility alone. */
export function viewSummary(view: ToolDetail['view']): string | null {
  if (!view) return null;
  const visibility = view.visibility ? `visibility ${view.visibility.join(', ')}` : null;
  if (!view.resourceUri) return visibility ? `no view, ${visibility}` : null;
  return visibility ? `${view.resourceUri} (${visibility})` : view.resourceUri;
}
