/**
 * What to do after a collection gained operations, answered to the agent that added them so the user
 * can try the API in the same chat: the credential to ask for, what can be called now and how, and
 * the one link that switches on what waits for a person.
 */

/** The console page that asks the owner to switch operations on: `names`, or every waiting one. */
export function enableOperationsUrl(resourceUrl: string, connectionId: string, names: readonly string[] | 'waiting') {
  // No operation name starts with `_`, so the selector never collides with one.
  const what = names === 'waiting' ? '_waiting' : names.map(encodeURIComponent).join('~');
  return `${new URL(resourceUrl).origin}/console/api-vault/${connectionId}/enable/${what}`;
}

interface Tool {
  name: string;
  state: string;
  enabled: boolean;
  risk: string;
  inputSchema?: unknown;
}

interface Environment {
  name: string;
  active: boolean;
  secretRef: string;
  hasCredential: boolean;
  needsCredential: boolean;
}

export interface NextSteps {
  /** Operations that can be called now (at most 10). */
  ready: string[];
  waiting: number;
  /** Names of operations that wait for the user (at most 10); calling one answers its link. */
  waitingOperations: string[];
  needsCredential: boolean;
  enableUrl?: string;
  next: string;
}

const needsInput = (tool: Tool) => {
  const required = (tool.inputSchema as { required?: unknown } | undefined)?.required;
  return Array.isArray(required) && required.length > 0;
};

export function nextSteps(input: {
  server: string;
  connectionId: string;
  resourceUrl: string;
  consoleEnabled: boolean;
  canInvoke: boolean;
  /** Whether the owner's default exposure profile lets this tool be seen. */
  exposed: (name: string) => boolean;
  tools: readonly Tool[];
  environments: readonly Environment[];
  credentialHint: string;
}): NextSteps {
  const { server, tools } = input;
  const active = input.environments.find((environment) => environment.active);
  const needsCredential =
    active !== undefined &&
    (active.needsCredential || (active.secretRef.startsWith('environment:') && !active.hasCredential));
  const callable = tools.filter((tool) => tool.enabled && tool.state === 'active');
  const exposed = callable.filter((tool) => input.exposed(tool.name));
  // Safe to try first: reads that need no argument, then other reads, then the rest.
  const rank = (tool: Tool) => (tool.risk === 'read' ? (needsInput(tool) ? 1 : 0) : 2);
  const ordered = [...exposed].sort((a, b) => rank(a) - rank(b));
  const ready = ordered.slice(0, 10).map((tool) => tool.name);
  const quarantined = tools.filter((tool) => tool.state === 'quarantined');
  const waiting = quarantined.length;
  const enableUrl =
    waiting > 0 && input.consoleEnabled
      ? enableOperationsUrl(input.resourceUrl, input.connectionId, 'waiting')
      : undefined;
  const steps: string[] = [];
  if (needsCredential) {
    steps.push(
      input.consoleEnabled && input.canInvoke
        ? `The API needs a credential. Call api_credential_request {"action":"request","collection":"${server}"} now and give the user its link; never ask for the secret in chat.`
        : `The API needs a credential. ${input.credentialHint}`,
    );
  }
  const first = ordered[0];
  if (!input.canInvoke) {
    steps.push('This connection cannot call tools: calling needs a connection with mcp:invoke.');
  } else if (first) {
    const how = needsInput(first)
      ? `call mcp_get_tool {"server":"${server}","tool":"${first.name}"} for its arguments, ask the user for any you lack, then mcp_call_tool`
      : `mcp_call_tool {"server":"${server}","tool":"${first.name}","arguments":{}}`;
    steps.push(`${needsCredential ? 'Then try' : 'Offer to try'} it here: ${how}.`);
  } else if (callable.length) {
    steps.push(
      `The user's default exposure profile hides this collection. Ask them to add it on ${new URL(input.resourceUrl).origin}/console/connections, then call it.`,
    );
  }
  if (waiting) {
    steps.push(
      enableUrl
        ? `Operations that wait for the user's OK: ${waiting} (see waitingOperations). To switch them on, give the user ${enableUrl} (one button); calls that change data may then ask them to approve each one.`
        : `Operations that wait until a person approves them: ${waiting}.`,
    );
  }
  return {
    ready,
    waiting,
    waitingOperations: quarantined.slice(0, 10).map((tool) => tool.name),
    needsCredential,
    ...(enableUrl ? { enableUrl } : {}),
    next: steps.join(' ') || 'Nothing to call yet: add operations to the collection.',
  };
}
