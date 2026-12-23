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
  title: string;
  items: readonly FeatureItem[];
}

export interface IncomingFeature {
  name: string;
  description: string;
  issues: readonly number[];
}

export const SHIPPED_FEATURE_GROUPS: readonly FeatureGroup[] = [
  {
    title: 'One MCP endpoint',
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
    title: 'MCP over MCP',
    items: [
      {
        name: 'Federated upstream servers',
        description:
          'Connect remote MCP servers once, then list, search, inspect and call their tools through gateway meta-tools such as mcp_search_tools and mcp_call_tool.',
      },
      {
        name: 'Exposure profiles',
        description:
          'Choose on-demand discovery, direct tool listing or a hybrid of both, and pin the tools you use most.',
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
        description:
          'Deterministic routing picks the right capability for a task, with an optional rerank that uses your own model key.',
      },
      {
        name: 'Safe egress',
        description: 'Upstream calls go over HTTPS only; private and cloud metadata addresses are refused.',
      },
    ],
  },
  {
    title: 'API over MCP',
    items: [
      {
        name: 'Your REST APIs as MCP tools',
        description:
          'Import a REST API from OpenAPI, Postman, cURL or YAML, review it, and let agents discover and call its operations through the same policy, approvals and audit trail as any other tool.',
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
        name: 'SkillX packages',
        description: 'Operators can add pinned public skill packages beside the built-in ones.',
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
        description:
          'Agents upload files, or pull them from allowlisted hosts, into short-lived, inspected artifacts. Optional support for the draft MCP file transfer extension.',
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
          'Add and import connections, finish upstream sign-in, approve fingerprints, pin tools, set profiles and review audit, traces and health.',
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
      {
        name: 'Account and contributor tools',
        description:
          'Optional modules a gateway operator can turn on to expose AgentKit account and contributor actions as MCP tools.',
      },
    ],
  },
];

export const INCOMING_FEATURES: readonly IncomingFeature[] = [
  {
    name: 'AI subscription management',
    description:
      'Manage your AI subscriptions and account-wide quota across devices: grants and consent, device pairing, subscription tools, a dashboard, quota history and scheduling context.',
    issues: [73, 74, 75, 76, 77, 78, 79, 80, 81, 82],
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
    name: 'Paid kit content',
    description: 'Deliver paid kit content through signed entitlement leases.',
    issues: [69],
  },
  {
    name: 'More console pages',
    description:
      'Skills and kits, profiles, users and access, jobs and project tasks in the web console, with CLI parity.',
    issues: [64],
  },
  {
    name: 'Cost attribution and telemetry controls',
    description: 'Provider-measured cost next to usage, and settings to control telemetry.',
    issues: [66],
  },
];

export interface UseCase {
  icon: 'plug' | 'shield' | 'lock' | 'book' | 'chart' | 'robot';
  audience: string;
  title: string;
  description: string;
  /** A short monospace line showing the tool or setting involved. */
  snippet: string;
}

/** Concrete jobs the shipped features do, each naming the real tool or setting behind it. */
export const USE_CASES: readonly UseCase[] = [
  {
    icon: 'plug',
    audience: 'Every agent user',
    title: 'One sign-in for all your MCP servers',
    description:
      'Connect your remote MCP servers to the gateway once. Claude Code, Claude Desktop and any other client then find and call their tools through a single endpoint instead of one config per server per machine.',
    snippet: 'mcp_search_tools → mcp_call_tool',
  },
  {
    icon: 'shield',
    audience: 'Teams shipping with agents',
    title: 'Put risky tools behind an approval when you want to',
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
    icon: 'book',
    audience: 'Skill authors',
    title: 'Ship skills to every agent',
    description:
      'Serve agent skills over MCP from one place, keep a personal library you can update and roll back, and let every connected client read the same verified version.',
    snippet: 'skills_search · skills_read',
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
      'An open-source MCP gateway. It is one remote MCP endpoint that federates the MCP servers, skills and files your agents use, and puts sign-in, policy, approvals and an audit trail in front of them.',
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
    question: 'What is API over MCP?',
    answer:
      'A way for agents to use your own REST APIs through this gateway, the same way they use MCP servers. Import an API from OpenAPI, Postman, cURL or YAML; its operations become MCP tools; credentials stay sealed in the gateway; and every call passes the same policy, approvals and audit trail. Each part is switched on by its own gateway setting.',
  },
  {
    question: 'What does “incoming” mean on this page?',
    answer:
      'Planned work tracked in an open GitHub issue. It is not available yet; follow the linked issue for status.',
  },
];
