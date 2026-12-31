import type { GetPromptResult, Prompt } from '@modelcontextprotocol/server';
import { scrubUpstreamText } from '../../upstream/upstream-error.js';
import { invalidParams } from './content-errors.js';
import { DIAGNOSTICS_URI_TEMPLATE, EFFECTIVE_PROFILE_URI, POLICY_SUMMARY_URI } from './first-party-resources.js';

/**
 * First-party prompts: user-selected entry points that walk a person and their agent through the
 * gateway. Static text naming the real tools, resources and console pages; an argument only fills
 * in a name. A prompt grants nothing and runs nothing: every step it names still needs its own
 * scope and policy, and changes are made by the owner in the web console, never with a token.
 */
interface FirstPartyPrompt {
  definition: Prompt;
  /** Argument names whose value completes from the caller's connection names. */
  serverArguments: readonly string[];
  /** `consoleUrl` is null on an instance without the web console. */
  render(args: Readonly<Record<string, string>>, consoleUrl: string | null, has: PromptTools): string;
}

/** The tools a prompt may name only when the caller is registered them (see `chat-tools.ts`). */
export interface PromptTools {
  addServer?: boolean;
  memory?: boolean;
  saveWorkflow?: boolean;
  listApprovals?: boolean;
}

/** Longest value a first-party prompt argument accepts. */
export const MAX_FIRST_PARTY_ARGUMENT_CHARS = 200;

const quoted = (value: string | undefined, fallback: string) => (value ? `"${value}"` : fallback);

/** A console page as a link, or what to say where the instance has no console. */
const page = (consoleUrl: string | null, path: string, name: string) =>
  consoleUrl ? `${consoleUrl}${path}` : `${name} in the gateway’s management client (this instance has no web console)`;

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
    render: (args, consoleUrl, has) =>
      [
        `Help me connect the MCP server ${quoted(args.url, 'I name')} to the AgentKit gateway as ${quoted(args.name, 'a connection I name')}.`,
        '',
        'Connecting a server and entering its credential are confirmed by me outside this chat, and you never ask for a key or password. Guide me:',
        has.addServer
          ? `1. Call mcp_add_server with its url and name, and give me the setupUrl it returns: I confirm there, then sign in or paste the key. I can also open ${page(consoleUrl, '/connections/new', 'the page that adds a server')} myself.`
          : `1. Open ${page(consoleUrl, '/connections/new', 'the page that adds a server')}. Enter the name and address, then sign in or paste the key there.`,
        '2. Finish on the server’s page: sign in where it asks, test it and read its tools.',
        `3. Back here: call mcp_list_servers and mcp_search_tools to confirm the server and its tools appear, and read ${EFFECTIVE_PROFILE_URI} to check that your exposure profile includes it.`,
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
    render: (args, consoleUrl) =>
      [
        `A tool call through the AgentKit gateway is failing on the server "${args.server}"${args.tool ? `, tool "${args.tool}"` : ''}. Diagnose it without changing anything:`,
        `1. Call mcp_diagnose with {"server": "${args.server}"} and read status, lastErrorCode and hint (the same view is the resource ${DIAGNOSTICS_URI_TEMPLATE}).`,
        `2. ${args.tool ? `Call mcp_get_tool with {"server": "${args.server}", "tool": "${args.tool}"}` : 'Find the tool with mcp_search_tools'} and compare the arguments with its input schema.`,
        `3. To see whether a policy denies the tool or requires approval, read ${POLICY_SUMMARY_URI} if you can; otherwise send me to ${page(consoleUrl, '/tools', 'the tools page')}.`,
        '4. Explain the error code from the failing call: invalid_arguments and schema_unsupported mean the arguments or schema; approval_required and approval_invalid mean a person must approve the exact call (at approvalUrl); approval_denied means a person refused it; policy_denied means a policy; auth_required means the connection needs a new credential or authorization; budget_exceeded, too_large and timeout mean the upstream needed more than one call allows; rate_limited means wait for retryAfter seconds.',
        `Fixes to connections, policies and approvals are mine to make, at ${page(consoleUrl, '/connections', 'the servers page')}; you never make them.`,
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
    render: (_args, consoleUrl, has) =>
      [
        'Help me review the tool calls waiting for my approval in the AgentKit gateway.',
        '',
        'Only I decide approvals, signed in to the gateway myself; an agent can never approve its own call, and a "yes" in this chat is not an approval. Guide me:',
        `1. Open ${page(consoleUrl, '/approvals', 'the approvals page')}. Each request shows the server, the tool and the exact arguments.`,
        `2. ${has.listApprovals ? 'Say what is waiting first (observability_list_approvals). ' : ''}Use mcp_get_tool to explain what a tool does.`,
        '3. I approve or deny each one there. An approval is single use: after I approve, repeat the exact call that asked.',
        `4. If I keep approving the same kind of call, suggest a rule change for me to make; ${POLICY_SUMMARY_URI} shows the current rules.`,
      ].join('\n'),
  },
  {
    definition: {
      name: 'gateway_find_tool',
      title: 'Find and use a connected tool',
      description: 'Search your connected MCP servers for a tool that fits a task, then call it.',
      arguments: [{ name: 'task', description: 'What you want to get done', required: true }],
    },
    serverArguments: [],
    render: (args, _consoleUrl, has) =>
      [
        `Task: ${args.task}`,
        '',
        ...(has.memory ? ['First recall what you know about it with memory (action recall).'] : []),
        'Use the AgentKit gateway to find a tool for this task:',
        '1. Call mcp_search_tools with a few keywords from the task (mcp_list_servers lists your servers).',
        '2. The best hits carry inputSchema and fingerprint; check the risk. Use mcp_get_tool only when you need more.',
        '3. Call it with mcp_call_tool, passing that fingerprint. If it answers approval_required, give me its approvalUrl, then repeat the exact call with the approvalId.',
        'Finding a tool does not grant permission to call it; do not try another route around a refusal.',
        ...(has.addServer ? ['If what I need is not connected, propose it with mcp_add_server.'] : []),
        ...(has.memory ? ['Remember a durable fact I tell you with memory (action remember).'] : []),
        ...(has.saveWorkflow
          ? ['If it took several steps I will want again, offer to save them with mcp_save_workflow.']
          : []),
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
export function getFirstPartyPrompt(
  name: string,
  args: Readonly<Record<string, string>>,
  consoleUrl: string | null = null,
  has: PromptTools = {},
): GetPromptResult | null {
  const prompt = BY_NAME.get(name);
  if (!prompt) return null;
  const refusal = checkPromptArguments(prompt.definition.arguments ?? [], args, MAX_FIRST_PARTY_ARGUMENT_CHARS);
  if (refusal) throw refusal;
  // The values are the caller's own; hidden characters and line breaks are still removed so a value
  // cannot restructure the prompt.
  const clean = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, scrubUpstreamText(value, [])]));
  return {
    ...(prompt.definition.description ? { description: prompt.definition.description } : {}),
    messages: [{ role: 'user', content: { type: 'text', text: prompt.render(clean, consoleUrl, has) } }],
  };
}

/** Whether a first-party prompt argument completes from the caller's connection names. */
export function completesServerName(promptName: string, argument: string): boolean | null {
  const prompt = BY_NAME.get(promptName);
  if (!prompt) return null;
  return prompt.serverArguments.includes(argument);
}
