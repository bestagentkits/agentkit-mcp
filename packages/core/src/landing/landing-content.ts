/**
 * What the landing page says the gateway does. Every entry traces to the README, the docs in
 * `docs/` or an issue in this repository; keep it that way and update it when a feature ships or a
 * plan changes. Shipped features describe the code as it is; incoming ones link their open issue.
 */

export interface FeatureItem {
  name: string;
  description: string;
}

export interface FeatureGroup {
  id?: string;
  /** A line above the list, linking under the repository; `preview` marks a feature still in preview. */
  note?: { preview?: boolean; text: string; link: string; path: string };
  title: string;
  items: readonly FeatureItem[];
}

export interface IncomingFeature {
  name: string;
  description: string;
  issues: readonly number[];
}

export interface PrimaryFeature extends FeatureGroup {
  id: string;
  icon: 'book' | 'plug' | 'api' | 'database' | 'terminal' | 'robot';
}

/** The hero shortcuts and the first feature groups follow the same order. */
export const PRIMARY_FEATURES: readonly PrimaryFeature[] = [
  {
    id: 'skills',
    icon: 'book',
    title: 'Skills over MCP',
    items: [
      {
        name: 'Native skills',
        description:
          'Agent skills served through the MCP skills extension, with digest-verified reads and compatibility tools for clients without it.',
      },
      {
        name: 'Personal skill library',
        description: 'Install, update, enable, disable and roll back your own skills.',
      },
      {
        name: 'Your AgentKit kits',
        description: 'The skills of the kits you own are served to your own sessions only.',
      },
    ],
  },
  {
    id: 'mcps',
    icon: 'plug',
    title: 'MCPs over MCP',
    items: [
      {
        name: 'Federated upstream servers',
        description:
          'Connect remote MCP servers once, then list, search, inspect and call their tools through gateway meta-tools such as mcp_search_tools and mcp_call_tool.',
      },
      {
        name: 'Exposure profiles',
        description:
          'A handful of core tools finds and runs everything you connect; pin the tools you want listed by name.',
      },
      {
        name: 'Catalog quarantine',
        description:
          'When an upstream changes a tool, resource or prompt definition, no agent sees the change until you approve its fingerprint.',
      },
      {
        name: 'Upstream sign-in',
        description:
          'Upstream servers authenticate with OAuth (PKCE), an API key or a header; credentials are stored sealed, and configs can be imported in bulk.',
      },
      {
        name: 'Decision layer',
        description: 'Deterministic routing picks the right capability for a task.',
      },
      {
        name: 'Safe egress',
        description: 'Upstream calls go over HTTPS only; private and cloud metadata addresses are refused.',
      },
    ],
  },
  {
    id: 'apis',
    icon: 'api',
    title: 'APIs over MCP',
    items: [
      {
        name: 'Your REST APIs, ready for agents',
        description:
          'Import a REST API from OpenAPI (JSON or YAML), Postman or cURL, review it, and let agents discover and call its operations through the same policy, approvals and audit trail as any other tool.',
      },
      {
        name: 'Keys never reach the model',
        description:
          'API credentials are stored sealed and added only when a call is sent, and are scrubbed from every response, log and history entry.',
      },
      {
        name: 'Versions, history and sharing',
        description:
          'Preview an import before applying it, diff and roll back versions, review call history, and share collections with a workspace while each member keeps their own credentials.',
      },
      {
        name: 'Workflows, monitoring and caching',
        description:
          'Saved workflows of governed calls, connection monitoring that shows what an upstream change breaks, and an opt-in cache for reviewed read-only tools.',
      },
      {
        name: 'Code Mode and local APIs',
        description:
          'Agents can script several calls in a sandbox instead of one call per turn, and a device route reaches APIs that only answer on your own machine.',
      },
    ],
  },
  {
    id: 'databases',
    icon: 'database',
    title: 'Databases over MCP',
    note: {
      text: 'You host a small database runner next to your data.',
      link: 'Read the database guide',
      path: 'blob/main/docs/databases.md',
    },
    items: [
      {
        name: 'Published reads, not a database login',
        description:
          'Publish named, versioned read operations such as order_status. Agents send typed parameters; they never see the connection details or write SQL.',
      },
      {
        name: 'Credentials stay with the runner',
        description:
          'It reads PostgreSQL, Supabase, MySQL, SQLite, MongoDB or Cloudflare D1 and keeps the connection details. Returned rows pass through the gateway to your agent, so publish only fields it may see.',
      },
      {
        name: 'Read-only and scoped to a tenant',
        description:
          'Each grant names one tenant and the runner adds that match to every read. A read returns at most 200 rows and 128 KiB.',
      },
      {
        name: 'Changes and custom queries when you want them',
        description:
          'Connect in the console and choose what agents may do: read only, change picked tables, or full access with their own queries. Ask to approve each change, and see an encrypted 30-day log of what ran.',
      },
      {
        name: 'Reviewed before use',
        description:
          'A new or changed operation waits until you approve its fingerprint, and every call passes the same policy and audit trail as your other tools.',
      },
      {
        name: 'Skills included',
        description:
          'The database-setup, database-query and database-debug skills guide setup, queries and troubleshooting.',
      },
    ],
  },
  {
    id: 'ssh',
    icon: 'terminal',
    title: 'SSH over MCP',
    note: {
      text: 'You run a small SSH runner inside your network.',
      link: 'Read the runner guide',
      path: 'blob/main/apps/ssh-runner/README.md',
    },
    items: [
      {
        name: 'Keys stay on your network',
        description:
          'Pair a small Linux runner with the gateway. Server addresses and SSH keys stay on that machine, it connects out over HTTPS, and host keys are pinned.',
      },
      {
        name: 'Named actions, not a shell',
        description:
          'Grant one app specific actions, services and folders until an expiry date. There is no generic shell, terminal or port forwarding.',
      },
      {
        name: 'Check services and read files',
        description:
          'Agents check system, disk and service status, list folders and read bounded text excerpts, then follow each job with ssh_get_job.',
      },
      {
        name: 'Changes wait for you',
        description:
          'Restarts, uploads and downloads wait for your approval in the console, even in automatic mode, and every job leaves a receipt.',
      },
      {
        name: 'No silent retries',
        description: 'If the result of a change is lost, the job is marked outcome_unknown instead of being run again.',
      },
    ],
  },
  {
    id: 'agents',
    icon: 'robot',
    title: 'Agents over MCP',
    note: {
      preview: true,
      text: 'Connect your own model provider to start a run. The provider may bill you.',
      link: 'Connect a provider',
      path: 'blob/main/docs/swarm.md#choose-a-model-provider',
    },
    items: [
      {
        name: 'Work in the background',
        description:
          'Hand research or a GitHub issue to AgentKit Swarm. Cloud agents keep working after you close your client.',
      },
      {
        name: 'Choose the scope',
        description:
          'Review the plan with swarm_preview and set a spending limit before swarm_start. AgentKit charges nothing during the preview.',
      },
      {
        name: 'Check in from another device',
        description:
          'Follow progress with swarm_status or pause and stop work with swarm_control. Open the result in the console or fetch it with swarm_result.',
      },
      {
        name: 'Review what changed',
        description:
          'Read the research report or inspect a patch. With GitHub access, agents can open a draft pull request for you to review.',
      },
    ],
  },
];

export const OTHER_FEATURES: readonly FeatureGroup[] = [
  {
    title: 'One MCP for all',
    items: [
      {
        name: 'Streamable HTTP, both protocol eras',
        description:
          'A stateless remote endpoint built on the official TypeScript SDK serves 2026-07-28 clients and 2025-era clients from the same handler.',
      },
      {
        name: 'Protocol hardening',
        description:
          'Routing headers must agree with the body, request bodies are capped at 4 MiB, and list-changed notifications reach clients that subscribe.',
      },
      {
        name: 'Runs anywhere',
        description:
          'One portable core with Cloudflare Workers and Node adapters, checked by a shared conformance suite. Self-host it with Node or Docker.',
      },
    ],
  },
  {
    title: 'Background tool calls',
    items: [
      {
        name: 'Autonomous by default',
        description:
          'Your agents keep working without stopping to ask. You choose which actions need your review, for the account, a connection or a tool.',
      },
      {
        name: 'Calls that outlive the chat',
        description:
          'Long-running tool calls, workflows, scripts and functions can go on in the background after the agent disconnects; results wait for 24 hours.',
      },
      {
        name: 'Safe repeats',
        description: 'A write sent with an idempotency key runs once; repeats within 24 hours get the first answer.',
      },
      {
        name: 'Check before a long run',
        description:
          'mcp_diagnose reports everything missing at once (an ended sign-in, a missing key, a changed tool) with one link where you fix it.',
      },
      {
        name: 'Stop button and run summary',
        description:
          'Stop all agents ends background work in one action, and a run summary tells you what your agents did.',
      },
    ],
  },
  {
    title: 'Sign-in and identity',
    items: [
      {
        name: 'AgentKit OAuth',
        description:
          'The gateway is an OAuth protected resource: your client signs you in with your AgentKit account and the gateway checks every token locally, audience included.',
      },
      {
        name: 'Scoped access',
        description:
          'Separate scopes for reading skills, discovering, invoking and managing MCP servers, and reading observability data.',
      },
      {
        name: 'Service principals',
        description:
          'Automation can connect with OAuth client credentials, without a browser and without owner rights.',
      },
    ],
  },
  {
    title: 'Policy and approvals',
    items: [
      {
        name: 'Owner policies',
        description:
          'Tools run without interrupting you by default. Turn on review to approve risky actions first, or allow, deny or require approval for one connection or one tool.',
      },
      {
        name: 'Held calls',
        description:
          'A call that needs approval is held and answered with a link to the approval page, where you decide that exact call once before it runs. The console lists held calls and links there.',
      },
      {
        name: 'Argument validation',
        description:
          'Tool arguments are checked against their JSON Schema before any upstream sees them, and bad input fails closed.',
      },
    ],
  },
  {
    title: 'Tasks, files and events',
    items: [
      {
        name: 'MCP Tasks',
        description:
          'A catalog refresh can run as a durable MCP Task that clients poll or cancel; the same jobs are listed in the REST API.',
      },
      {
        name: 'Artifacts',
        description: 'Agents upload files into short-lived, inspected artifacts.',
      },
      {
        name: 'Event webhooks',
        description: 'Signed webhook deliveries for events such as an approval waiting for you.',
      },
    ],
  },
  {
    title: 'MCP Apps',
    items: [
      {
        name: 'Interactive views in your client',
        description:
          'Gateway-owned, read-only views open next to the tools they belong to in clients that support MCP Apps, styled with these same design tokens.',
      },
    ],
  },
  {
    title: 'Observability and audit',
    items: [
      {
        name: 'Audit trail',
        description:
          'Every gateway decision is recorded with its outcome and kept for 90 days by default. Audit and trace snapshots can be shared read-only with named people.',
      },
      {
        name: 'Logs, traces and health',
        description:
          'Overview, errors, invocations, traces, upstream health and pending approvals, as MCP tools and as a REST API.',
      },
      {
        name: 'Usage analytics',
        description: 'Up to 31 days of usage figures with their provenance, exportable as JSON or CSV.',
      },
    ],
  },
  {
    title: 'Web console',
    items: [
      {
        name: 'Manage it in the browser',
        description:
          'Add and import connections, finish upstream sign-in, approve fingerprints, pin tools, set profiles, review audit, traces and health, and stop all agents.',
      },
      {
        name: 'Sign in with AgentKit',
        description: 'The console signs you in with your AgentKit account; nothing to install.',
      },
    ],
  },
  {
    title: 'AgentKit modules',
    items: [
      {
        name: 'Build with AK',
        description: 'Build with AK tools, prompts and resources, reached through the same sign-in.',
      },
    ],
  },
];

export const INCOMING_FEATURES: readonly IncomingFeature[] = [
  {
    name: 'Runtime config sync',
    description: 'Keep the global config of your agent runtimes the same across your machines.',
    issues: [231],
  },
  {
    name: 'Upstream MCP Apps federation',
    description:
      'Bring the interactive views of connected MCP servers through the gateway, with scoped handles and mediated actions.',
    issues: [84],
  },
  {
    name: 'Project tasks',
    description: 'Track project tasks across MCP tools, the dashboard and MCP Apps for hybrid agent runtimes.',
    issues: [59],
  },
  {
    name: 'Simpler first run',
    description: 'Connect a server in one step, with plain language and working presets for every setting.',
    issues: [213, 214, 212],
  },
];

export interface UseCase {
  icon: 'plug' | 'api' | 'database' | 'terminal' | 'shield' | 'lock' | 'book' | 'chart' | 'robot';
  audience: string;
  title: string;
  description: string;
  /** A short monospace line showing the tool or setting involved. */
  snippet: string;
}

// Each example names the tool or setting behind it, and any limits on availability.
export const USE_CASES: readonly UseCase[] = [
  {
    icon: 'book',
    audience: 'Skill authors',
    title: 'Your skills in every agent',
    description:
      'Serve agent skills over MCP from one place, keep a personal library you can update and roll back, and let every connected client read the same verified version.',
    snippet: 'skills_search · skills_read',
  },
  {
    icon: 'plug',
    audience: 'Every agent user',
    title: 'Connect your servers once',
    description:
      'Connect your remote MCP servers to the gateway. Claude Code, Claude Desktop and other clients can then find their tools through a single endpoint.',
    snippet: 'mcp_search_tools → mcp_call_tool',
  },
  {
    icon: 'api',
    audience: 'Builders with their own APIs',
    title: 'Your APIs, ready for your agents',
    description:
      'Import a REST API from OpenAPI (JSON or YAML), Postman or cURL. Agents call it like any MCP tool, and its key never reaches the model.',
    snippet: 'import → review → mcp_call_tool',
  },
  {
    icon: 'database',
    audience: 'Support and data teams',
    title: 'Answer questions from live data',
    description:
      'Give a support agent one operation that returns an order’s status and update time, with no database login and no general query tool.',
    snippet: 'mcp_call_tool → order_status(order_ref)',
  },
  {
    icon: 'terminal',
    audience: 'Server operators',
    title: 'Investigate a failing service',
    description:
      'Let an agent check whether a service is running and read a small config or report file from a folder you granted, then propose a restart that waits for your approval.',
    snippet: 'ssh_list_targets → ssh_run_action → ssh_get_job',
  },
  {
    icon: 'robot',
    audience: 'Swarm · Preview',
    title: 'Turn an issue into a draft pull request',
    description:
      'Give a cloud agent a GitHub issue and the checks you want it to run. Close your laptop and come back to the draft and test results.',
    snippet: 'swarm_preview → swarm_start → swarm_result',
  },
  {
    icon: 'shield',
    audience: 'Teams shipping with agents',
    title: 'Your rules for risky tools',
    description:
      'Agents run on their own by default. Turn on review for your account, one connection or one tool, and the agent’s call is held until you decide it once on the approval page.',
    snippet: 'policy: approve → call held until you say yes',
  },
  {
    icon: 'lock',
    audience: 'Security-minded owners',
    title: 'Stop silent tool changes',
    description:
      'If an upstream server changes what a tool, resource or prompt says it does, no agent sees the new definition until you approve its fingerprint, so a changed tool cannot slip into your agent unseen.',
    snippet: 'definition changed → kept from agents → approve fingerprint',
  },
  {
    icon: 'chart',
    audience: 'Operators',
    title: 'See exactly what your agents did',
    description:
      'Every decision lands in the audit trail. Search it, follow a trace, check upstream health and export usage as JSON or CSV when someone asks what happened.',
    snippet: 'observability_search_audit · observability_get_usage',
  },
  {
    icon: 'robot',
    audience: 'Automation',
    title: 'Run headless jobs safely',
    description:
      'Scheduled jobs and CI connect as service principals with OAuth client credentials: no browser, no owner rights, and the same policy and audit as everyone else.',
    snippet: 'grant_type=client_credentials',
  },
];

export interface FaqItem {
  question: string;
  answer: string;
}

export const FAQ: readonly FaqItem[] = [
  {
    question: 'What is AgentKit MCP?',
    answer:
      'An open-source MCP gateway that gives you one MCP for all: a single remote endpoint of your own that brings together the MCP servers, APIs, skills and files your agents use, with sign-in, policy, approvals and an audit trail in front of them.',
  },
  {
    question: 'What does “this one is yours” mean?',
    answer:
      'Your AgentKit account gets its own connections, credentials, skill library, rules and history. Beside the gateway’s built-in tools and skills, your agents reach what you connected or what was shared with you. You can also run the whole gateway yourself.',
  },
  {
    question: 'Which MCP clients can connect?',
    answer:
      'Claude Desktop is verified against the gateway, sign-in included. Claude Code is verified in the Code tab of the Claude desktop app; signing in from the Claude Code CLI has not been run yet. Any other client that speaks Streamable HTTP and MCP OAuth should connect the same way but is unverified; the support matrix in the repository tracks each one.',
  },
  {
    question: 'How do I sign in?',
    answer:
      'With your AgentKit account. The first request from your client gets an OAuth challenge, your client opens the AgentKit sign-in page, and after you approve it receives a token scoped to what you granted. You never paste a secret into a config file.',
  },
  {
    question: 'What happens when an upstream server changes its tools?',
    answer:
      'No agent sees the new definition until you approve its fingerprint, from the console or the management API (for example with the ak CLI). In Automatic mode a tool whose change breaks no call keeps running on the version you approved; any other changed tool, resource or prompt waits in quarantine.',
  },
  {
    question: 'Can an agent run a sensitive tool without me?',
    answer:
      'By default yes, and every call is recorded. Turn on review for your account, a connection or a tool to change that: the call is then held and answered with approval_required; it runs only after you approve it once on the approval page (the AgentKit account page for the hosted gateway), or with ak mcp gateway approvals on a self-hosted one. You can also deny a tool outright.',
  },
  {
    question: 'How are my upstream credentials stored?',
    answer:
      'Upstream OAuth tokens, API keys and headers are stored sealed with the gateway’s encryption keys, and upstream calls only go to public HTTPS addresses; private and cloud metadata addresses are refused.',
  },
  {
    question: 'How long is my activity kept?',
    answer:
      'Audit records are kept for 90 days by default. Usage figures cover up to 31 days and can be exported as JSON or CSV.',
  },
  {
    question: 'Can I run my own gateway?',
    answer:
      'Yes. The code is Apache-2.0 and runs on Cloudflare Workers, on Node or in Docker with SQLite storage. Self-hosting is documented step by step in the repository README.',
  },
  {
    question: 'How do APIs over MCP work?',
    answer:
      'A way for agents to use your own REST APIs through this gateway, the same way they use MCP servers. Import an API from OpenAPI (JSON or YAML), Postman or cURL; agents find and call its endpoints through a few fixed MCP tools; credentials stay sealed in the gateway; and every call passes the same policy, approvals and audit trail. Each part is switched on by its own gateway setting.',
  },
  {
    question: 'How do Databases over MCP work?',
    answer:
      'You run a small database runner next to your data, give it an HTTPS address the gateway can reach and add it to the gateway as a connection. You review each read it offers, then agents call it like any MCP tool. Agents never get the connection details or write SQL, and every read is limited to the tenant its grant names. A database you connect in the console can also let agents change data and run their own queries, at the access level you choose.',
  },
  {
    question: 'Can an agent run any command over SSH?',
    answer:
      'No. You pair a private runner and grant named actions, services and folders for a limited time; there is no generic shell. Restarts, uploads and downloads wait for your approval. The hosted gateway has SSH over MCP on, and an app reaches a server only after you pair a runner and grant it. An app that was already connected signs in again and allows SSH. A self-hosted gateway turns it on by adding ssh to MODULES.',
  },
  {
    question: 'What does “incoming” mean on this page?',
    answer:
      'Planned work tracked in an open GitHub issue. It is not available yet; follow the linked issue for status.',
  },
];
