import { useState } from 'preact/hooks';
import { useConsole } from '../state.js';

export function claudeCommand(endpoint: string) {
  // Preserve URL escapes and IPv6 brackets while quoting the argument for a POSIX shell.
  return "claude mcp add --transport http agentkit '" + endpoint.replaceAll("'", "'\"'\"'") + "'";
}

export function ClientSetup() {
  const { session } = useConsole();
  const endpoint = session.resourceUrl;
  const [choice, select] = useState('Claude Desktop');
  const [feedback, setFeedback] = useState('');
  const server = { url: endpoint };
  const configs: Record<string, string> = {
    'Claude Desktop': endpoint,
    'Claude Code': claudeCommand(endpoint),
    Codex: `[mcp_servers.agentkit]\nurl = ${JSON.stringify(endpoint)}`,
    'VS Code': JSON.stringify({ servers: { agentkit: { type: 'http', ...server } } }, null, 2),
    Cursor: JSON.stringify({ mcpServers: { agentkit: server } }, null, 2),
    ChatGPT: endpoint,
  };
  const instructions: Record<string, string> = {
    'Claude Desktop': 'Open Settings → Connectors and add a custom connector with this URL.',
    'Claude Code': 'Run this in a POSIX shell in your project, then open /mcp to sign in.',
    Codex: 'Add this entry to config.toml, then run codex mcp login agentkit.',
    'VS Code': 'Merge this entry into .vscode/mcp.json and start the server.',
    Cursor: 'Merge this server into .cursor/mcp.json.',
    ChatGPT: 'If your workspace allows custom MCP apps, use this server URL in developer mode.',
  };
  const configuration = configs[choice] ?? endpoint;
  return (
    <div class="client-setup">
      <label class="field">
        AI client
        <select
          value={choice}
          onChange={(e) => {
            select(e.currentTarget.value);
            setFeedback('');
          }}
        >
          {Object.keys(configs).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
      <p>{instructions[choice]}</p>
      <pre>{configuration}</pre>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(configuration);
            setFeedback('Copied');
          } catch {
            setFeedback('Select the configuration above and copy it manually.');
          }
        }}
      >
        Copy configuration
      </button>{' '}
      <span role="status">{feedback}</span>
      <p class="meta">
        Sign in with the same account. Client versions and workspace policies affect OAuth support.{' '}
        {choice !== 'Claude Desktop' && 'This configuration is guidance, not a verified sign-in on this host.'}
      </p>
    </div>
  );
}
