import { DATABASE_SKILL_FILES } from './database-skills.js';
import { SSH_SKILL_FILES } from './ssh-skill-files.js';
import { SWARM_SKILL_FILES } from './swarm-skill-files.js';

/**
 * Small set of portable, redistributable skills authored for this repository (Apache-2.0).
 * They prove native Skills over MCP discovery, digest verification and progressive disclosure
 * without shipping any commercial content. Real catalogs come from SkillX installations.
 */
export const BUILTIN_SKILL_FILES: Readonly<Record<string, string>> = {
  'agentkit-mcp-getting-started/SKILL.md': `---
name: agentkit-mcp-getting-started
description: Explain how to connect an MCP host to an AgentKit MCP gateway and discover skills and tools. Use when a user asks how to set up or use this gateway.
license: Apache-2.0
---
# Getting started with AgentKit MCP

1. Add the gateway endpoint to your MCP host as a remote Streamable HTTP server.
2. Sign in with AgentKit when the host asks (OAuth with PKCE). Public capabilities work without an account.
3. Call \`server_info\` to see the protocol version, enabled modules and your granted scopes.
4. Find any tool, API endpoint or database with \`mcp_search_tools\`: only a few core tools are listed.
5. List skills with the native \`skills/list\` method, or call the \`skills_search\` compatibility tool on hosts without native skills support.

See [references/troubleshooting.md](references/troubleshooting.md) when a call fails.
`,
  'agentkit-mcp-getting-started/references/troubleshooting.md': `# Troubleshooting

- **401 invalid_token**: the token expired or was issued for another server. Sign in again; tokens are bound to this exact endpoint.
- **insufficient_scope** (HTTP 403 with a \`WWW-Authenticate\` scope challenge on REST and on MCP skills requests; a JSON-RPC error with code -32003 or a tool error elsewhere over MCP): the operation needs a scope you have not granted. Re-run sign-in and approve the listed scope.
- **Tool missing from tools/list**: only a few core tools are listed. Find any other one with \`mcp_search_tools\` and run it with the tool its \`callWith\` names; a gateway tool takes no \`server\`. One that search does not find is disabled by your profile or policy, or its module is off: \`server_info\` lists enabled modules.
`,
  'conventional-commits/SKILL.md': `---
name: conventional-commits
description: Write commit messages and pull request titles in the Conventional Commits format so release tooling can compute versions and changelogs. Use when committing or titling a PR.
license: Apache-2.0
---
# Conventional Commits

Format: \`type(scope): summary\` in the imperative mood, at most 72 characters.

| Type | Use for | Release effect |
|---|---|---|
| feat | user-visible capability | minor |
| fix | bug fix | patch |
| perf | performance improvement | patch |
| docs, test, ci, build, chore, refactor, style | everything else | none |

Add \`!\` after the type or a \`BREAKING CHANGE:\` footer for incompatible changes (major).
`,
  'mcp-tool-design/SKILL.md': `---
name: mcp-tool-design
description: Review or design MCP tool contracts with clear names, bounded JSON Schema inputs, structured output and truthful annotations. Use when adding or reviewing MCP tools.
license: Apache-2.0
---
# MCP tool design checklist

- Name: \`domain_verb_object\`, 1-128 characters from \`[A-Za-z0-9_.-]\`.
- Input schema: object, every field described, strings and arrays bounded, enums for closed sets.
- Output: \`outputSchema\` plus \`structuredContent\`; repeat the JSON in a text block for older hosts.
- Errors: return \`isError: true\` with what failed and the next valid step; never leak stack traces or secrets.
- Annotations are hints: set \`readOnlyHint\`, \`destructiveHint\`, \`idempotentHint\` truthfully, and still authorize on the server.
- Pagination: opaque cursor, bounded page size, stable ordering.

Details: [references/annotations.md](references/annotations.md).
`,
  'mcp-tool-design/references/annotations.md': `# Annotation guide

| Hint | Set when |
|---|---|
| readOnlyHint: true | the tool changes nothing |
| destructiveHint: true | the tool may delete or overwrite data |
| idempotentHint: true | repeating the same call has no extra effect |
| openWorldHint: true | the tool reaches systems outside this server |

Hosts may skip confirmation for read-only tools, so a wrong \`readOnlyHint\` is a security bug.
`,
  'secure-secret-handling/SKILL.md': `---
name: secure-secret-handling
description: Handle API keys, tokens and other credentials without exposing them in chat, logs, commits or tool output. Use whenever a task touches a credential.
license: Apache-2.0
---
# Secure secret handling

- Never paste a secret into a conversation, issue, commit, log line or tool argument that is echoed.
- Read secrets from the environment or a secret store; report only presence (\`set\` / \`missing\`).
- Refer to a secret by its variable name, or as [redacted].
- Rotate any secret that was exposed, then remove it from history.
`,
  'release-checklist/SKILL.md': `---
name: release-checklist
description: Walk through a pre-release checklist for a service with beta and stable channels. Use before promoting a beta build to stable.
license: Apache-2.0
---
# Release checklist

1. The beta channel has run the candidate build without new errors.
2. The full test suite passed on the exact commit being promoted.
3. Release notes were generated from conventional commits and reviewed.
4. Database migrations are backward compatible, or a rollback path is written down.
5. The rollback command for the previous version is known and tested on staging.
`,
};

/** Publish instructions for optional tools only where those modules are available. */
export function builtinSkillFiles(config: {
  swarmEnabled: boolean;
  enabledModules?: readonly string[];
}): Readonly<Record<string, string>> {
  return {
    ...BUILTIN_SKILL_FILES,
    ...(config.enabledModules?.includes('gateway') && DATABASE_SKILL_FILES),
    ...(config.swarmEnabled && SWARM_SKILL_FILES),
    ...(config.enabledModules?.includes('ssh') && SSH_SKILL_FILES),
  };
}
