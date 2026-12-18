import type { GetPromptResult, Prompt } from '@modelcontextprotocol/server';
import { scrubUpstreamText } from '../../upstream/upstream-error.js';
import { invalidParams } from './content-errors.js';
import { DIAGNOSTICS_URI_TEMPLATE, EFFECTIVE_PROFILE_URI, POLICY_SUMMARY_URI } from './first-party-resources.js';

/**
 * First-party prompts: user-selected entry points that walk a person and their agent through the
 * gateway. Static text naming the real tools, resources and management routes; an argument only
 * fills in a name. A prompt grants nothing and runs nothing: every step it names still needs its own
 * scope, policy and, for changes, a person with an `mcp:manage` token.
 */
interface FirstPartyPrompt {
  definition: Prompt;
  /** Argument names whose value completes from the caller's connection names. */
  serverArguments: readonly string[];
  render(args: Readonly<Record<string, string>>): string;
}

/** Longest value a first-party prompt argument accepts. */
export const MAX_FIRST_PARTY_ARGUMENT_CHARS = 200;

const quoted = (value: string | undefined, fallback: string) => (value ? `"${value}"` : fallback);

const PROMPTS: readonly FirstPartyPrompt[] = [
  {
    definition: {
      name: 'gateway_connect_server',
      title: 'Connect an upstream MCP server',
      description: 'Steps to connect a remote MCP server to the gateway, authorize it and check that its tools appear.',
      arguments: [
        { name: 'name', description: 'Connection name to use (lowercase letters, digits, - and _)', required: false },
        { name: 'url', description: 'The server’s Streamable HTTP MCP endpoint (https)', required: false },
      ],
    },
    serverArguments: [],
    render: (args) =>
      [
        `Help me connect the MCP server ${quoted(args.url, 'I name')} to the AgentKit gateway as ${quoted(args.name, 'a connection I name')}.`,
        '',
        'Connections are changed only through the management API by a person, with a token that has mcp:manage and not mcp:invoke; you cannot make these changes with your own tools. Guide me through:',
        '1. POST /api/v1/connections with {"name", "url", "credential"} (credential type "none", "api_key" or "headers"). The credential is sealed and never shown again.',
        '2. For an OAuth server: POST /api/v1/connections/{id}/oauth/start, have the person open the returned authorizationUrl and approve; the gateway finishes in the browser. Only if the page shows a confirmation code, POST /api/v1/connections/{id}/oauth/complete with it.',
        '3. POST /api/v1/connections/{id}/test, then POST /api/v1/connections/{id}/refresh to read its tools, resources and prompts.',
        `4. Back here: call mcp_list_servers and mcp_search_tools to confirm the server and its tools appear, and read ${EFFECTIVE_PROFILE_URI} to check that your exposure profile includes it.`,
        'If a step fails, call mcp_diagnose with the connection name and follow its hint.',
      ].join('\n'),
  },
  {
    definition: {
      name: 'gateway_diagnose_tool_call',
      title: 'Diagnose a failing tool call',
      description: 'Find out why a call to a connected server’s tool fails and what to fix.',
      arguments: [
        { name: 'server', description: 'Connection name of the server', required: true },
        { name: 'tool', description: 'The failing tool, if known', required: false },
      ],
    },
    serverArguments: ['server'],
    render: (args) =>
      [
        `A tool call through the AgentKit gateway is failing on the server "${args.server}"${args.tool ? `, tool "${args.tool}"` : ''}. Diagnose it without changing anything:`,
        `1. Call mcp_diagnose with {"server": "${args.server}"} and read status, lastErrorCode and hint (the same view is the resource ${DIAGNOSTICS_URI_TEMPLATE}).`,
        `2. ${args.tool ? `Call mcp_get_tool with {"server": "${args.server}", "tool": "${args.tool}"}` : 'Find the tool with mcp_search_tools, then inspect it with mcp_get_tool'} and compare the arguments with its input schema.`,
        `3. To see whether a policy denies the tool or requires approval, read ${POLICY_SUMMARY_URI} if your token holds mcp:manage; otherwise ask the person who manages the gateway.`,
        '4. Explain the error code from the failing call: invalid_arguments and schema_unsupported mean the arguments or schema; approval_required and approval_invalid mean a person must approve the exact call (at approvalUrl); approval_denied means a person refused it; policy_denied means a policy; auth_required means the connection needs a new credential or authorization; budget_exceeded, too_large and timeout mean the upstream needed more than one call allows; rate_limited means wait for retryAfter seconds.',
        'Fixes to connections, policies and approvals are made by a person through the management API, never by you.',
      ].join('\n'),
  },
  {
    definition: {
      name: 'gateway_review_approvals',
      title: 'Review pending approvals',
      description: 'Walk through tool calls waiting for a human approval and how to decide them safely.',
      arguments: [],
    },
    serverArguments: [],
    render: () =>
      [
        'Help me review the tool calls waiting for my approval in the AgentKit gateway.',
        '',
        'Approvals are decided only by a person through the management API, with an mcp:manage token of a different client than the agent that asked; an agent can never approve its own call. Guide me through:',
        '1. GET /api/v1/approvals to list pending approvals: each names the connection, the tool, the fingerprint of the definition and a digest of the exact arguments.',
        '2. For each, check the tool with mcp_get_tool (same fingerprint) and confirm the call is one I expect.',
        '3. POST /api/v1/approvals/{id}/decision with {"decision": "approved"} or {"decision": "denied"}. An approval is single use and is used up when the call starts.',
        `4. If I keep approving the same kind of call, consider a policy change; ${POLICY_SUMMARY_URI} shows the current rules.`,
      ].join('\n'),
  },
  {
    definition: {
      name: 'gateway_find_tool',
      title: 'Find and use a connected tool',
      description: 'Search your connected MCP servers for a tool that fits a task, inspect it, then call it.',
      arguments: [{ name: 'task', description: 'What you want to get done', required: true }],
    },
    serverArguments: [],
    render: (args) =>
      [
        `Task: ${args.task}`,
        '',
        'Use the AgentKit gateway to find a tool for this task:',
        '1. Call mcp_search_tools with a few keywords from the task (mcp_list_servers lists your servers).',
        '2. Inspect the best hit with mcp_get_tool and check its input schema and risk.',
        '3. Call it with mcp_call_tool, passing the fingerprint from mcp_get_tool. A tool that is not read-only answers approval_required: ask me to approve it, then repeat the exact call with the approvalId.',
        'Finding a tool does not grant permission to call it; do not try another route around a refusal.',
      ].join('\n'),
  },
];

const BY_NAME = new Map(PROMPTS.map((prompt) => [prompt.definition.name, prompt]));

/** The names of the first-party prompts; reserved, so no federated prompt alias takes one. */
export const FIRST_PARTY_PROMPT_NAMES: ReadonlySet<string> = new Set(BY_NAME.keys());

export function firstPartyPrompts(): Prompt[] {
  return PROMPTS.map((prompt) => prompt.definition);
}

/**
 * Check the arguments of a prompt call against its declared arguments: values are strings within
 * `maxChars`, every required one is present and none is undeclared. Returns the error to throw.
 */
export function checkPromptArguments(
  declared: ReadonlyArray<{ name: string; required?: boolean | undefined }>,
  args: Readonly<Record<string, string>>,
  maxChars: number,
): ReturnType<typeof invalidParams> | null {
  const names = new Set(declared.map((argument) => argument.name));
  for (const [name, value] of Object.entries(args)) {
    if (!names.has(name)) {
      return invalidParams(
        'invalid_arguments',
        `Unknown prompt argument "${name.slice(0, 64)}"`,
        'List prompts again.',
        {
          argument: name.slice(0, 64),
        },
      );
    }
    if (typeof value !== 'string' || value.length > maxChars) {
      return invalidParams(
        'invalid_arguments',
        `Prompt argument "${name}" must be a string of at most ${maxChars} characters`,
        undefined,
        { argument: name },
      );
    }
  }
  for (const argument of declared) {
    if (argument.required && !args[argument.name]) {
      return invalidParams('invalid_arguments', `Prompt argument "${argument.name}" is required`, undefined, {
        argument: argument.name,
      });
    }
  }
  return null;
}

/** Get one first-party prompt, or null when the name is not one. */
export function getFirstPartyPrompt(name: string, args: Readonly<Record<string, string>>): GetPromptResult | null {
  const prompt = BY_NAME.get(name);
  if (!prompt) return null;
  const refusal = checkPromptArguments(prompt.definition.arguments ?? [], args, MAX_FIRST_PARTY_ARGUMENT_CHARS);
  if (refusal) throw refusal;
  // The values are the caller's own; hidden characters and line breaks are still removed so a value
  // cannot restructure the prompt.
  const clean = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, scrubUpstreamText(value, [])]));
  return {
    ...(prompt.definition.description ? { description: prompt.definition.description } : {}),
    messages: [{ role: 'user', content: { type: 'text', text: prompt.render(clean) } }],
  };
}

/** Whether a first-party prompt argument completes from the caller's connection names. */
export function completesServerName(promptName: string, argument: string): boolean | null {
  const prompt = BY_NAME.get(promptName);
  if (!prompt) return null;
  return prompt.serverArguments.includes(argument);
}
