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
          'When an upstream changes a tool, resource or prompt definition, the change waits in quarantine until you approve its fingerprint.',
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
        description: 'Allow, deny or require approval per user, per connection or per tool.',
      },
      {
        name: 'Held calls',
        description:
          'A call that needs approval is held, and a different client of the owner approves it once before it runs.',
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
        description: 'Long-running work becomes a durable job that clients can poll, update or cancel.',
      },
      {
        name: 'Artifacts',
        description:
          'Upload and pull files between agents and tools through the gateway, with the draft MCP file transfer extension.',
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
        description: 'Every gateway decision is recorded with its outcome and kept for 90 days by default.',
      },
      {
        name: 'Logs, traces and health',
        description:
          'Overview, errors, invocations, traces, upstream health and pending approvals, as MCP tools and as a REST API.',
      },
      {
        name: 'Usage analytics',
        description:
          'Up to 31 days of usage figures with their provenance, exportable as JSON or CSV and shareable with named people.',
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
