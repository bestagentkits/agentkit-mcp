import type { ToolCatalogList } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import { NAV, navListed, navLock } from '../app.js';
import { Modal } from '../dismiss.js';
import { toolRef } from '../exposure.js';
import { Icon, type IconName } from '../icons.js';
import { callItems, runItems, signInItems, skillItems, startItems, writtenSkillItems } from '../pages/waiting-items.js';
import { href, navigate, segment } from '../router.js';
import { useConsole } from '../state.js';
import { runStatus, runTitle } from '../swarm.js';
import { type ShellData, useShellData } from './data.js';
import type { ShellProps } from './sidebar.js';

export interface Command {
  group: string;
  label: string;
  hint?: string;
  /** More that finds it, beside its label and group. */
  words?: string;
  icon: IconName;
  run: () => void;
}

/** The commands the typed words name: all of them when nothing is typed. */
export function matching<T extends Pick<Command, 'label' | 'group' | 'words'>>(commands: readonly T[], text: string) {
  const needle = text.trim().toLowerCase();
  if (!needle) return [...commands];
  return commands.filter(({ label, group, words = '' }) => `${label} ${group} ${words}`.toLowerCase().includes(needle));
}

const go = (path: string) => () => navigate(path);

/** What the shell already read that a person may look for by name: what waits, servers, collections. */
export function namedCommands(data: ShellData, now: number): Command[] {
  const connections = data.connections.last?.data.items ?? [];
  const waiting = [
    ...runItems(data.runs.last?.data.runs ?? [], now),
    ...signInItems(connections),
    ...startItems(data.swarmApprovals.last?.data.approvals ?? [], now),
    ...callItems(data.approvals.last?.data.items ?? [], connections, now),
    ...skillItems(data.savedSkills.last?.data.items ?? []),
    ...writtenSkillItems(data.uploads.last?.data ?? []),
  ];
  return [
    ...waiting.map((item) => ({
      group: 'Needs you',
      label: item.title,
      words: item.sub,
      hint: item.action,
      icon: item.icon,
      run: go(item.href),
    })),
    ...[undefined, 'database', 'rest'].flatMap((kind) =>
      connections
        .filter((connection) => connection.kind === kind)
        .map((connection) => ({
          group: kind === 'database' ? 'Databases' : kind === 'rest' ? 'API collections' : 'Servers',
          label: connection.name,
          words: connection.url,
          icon: kind === 'database' ? ('database' as const) : kind === 'rest' ? ('key' as const) : ('server' as const),
          run: go(
            kind === 'database'
              ? href('/databases', { database: connection.id, tab: 'tools' })
              : href(`/${kind === 'rest' ? 'api-vault' : 'connections'}/${segment(connection.id)}`),
          ),
        })),
    ),
  ];
}

/**
 * The tools found, grouped by what they are: an API endpoint opens its collection and a database
 * query its database, since neither is a tool an assistant is listed (ADR 0091).
 */
export function toolCommands(items: ToolCatalogList['items'], data: Pick<ShellData, 'connections'>): Command[] {
  const kinds = new Map((data.connections.last?.data.items ?? []).map(({ id, kind }) => [id, kind]));
  const commands = items.map((tool): Command => {
    const kind = kinds.get(tool.connectionId);
    const found = { label: tool.name, hint: tool.connection };
    if (kind === 'rest') {
      const path = href(`/api-vault/${segment(tool.connectionId)}`);
      return { ...found, group: 'API endpoints', icon: 'key', run: go(path) };
    }
    if (kind === 'database') {
      const path = href('/databases', { database: tool.connectionId, tab: 'tools', tool: tool.name });
      return { ...found, group: 'Database queries', icon: 'database', run: go(path) };
    }
    const path = href('/tools', { q: tool.name, tool: toolRef(tool.connectionId, tool.name) });
    return { ...found, group: 'Tools', icon: 'tools', run: go(path) };
  });
  const order = ['Tools', 'API endpoints', 'Database queries'];
  return commands.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
}

/** Tools are not held by the shell: the gateway is asked for them as the words are typed. */
function useToolSearch(query: string) {
  const { client, onSignedOut } = useConsole();
  const [found, setFound] = useState<{ query: string; items: ToolCatalogList['items'] | null }>({
    query: '',
    items: [],
  });
  useEffect(() => {
    if (!query) return;
    let live = true;
    const timer = window.setTimeout(() => {
      client.get('GET /tools', {}, { q: query, limit: 25 }).then((result) => {
        if (!live) return;
        if (!result.ok && result.kind === 'signed_out') onSignedOut();
        setFound({ query, items: result.ok ? result.data.items : null });
      });
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query]);
  const answered = query !== '' && found.query === query;
  return {
    items: answered ? (found.items ?? []) : [],
    searching: query !== '' && !answered,
    failed: answered && found.items === null,
  };
}

/** Ctrl/⌘K: jump to a session, a page or anything known by name, or start one of the shell's actions. */
export function CommandPalette({
  supported,
  canStop,
  askStop,
  onClose,
  onChoose,
}: ShellProps & {
  onClose: () => void;
  /** Something was picked: whatever else lies over the page steps aside. */
  onChoose: () => void;
}) {
  const { session, capabilities } = useConsole();
  const data = useShellData();
  const [text, setText] = useState('');
  const [picked, setPicked] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => input.current?.focus(), []);

  const pages = NAV.flatMap((section) => section.items).filter(
    (item) => navListed(item, capabilities?.modules) && !navLock(item, session.scopes, supported),
  );
  const can = (path: string) => pages.some((item) => item.path === path);
  const now = Date.now();
  const needle = text.trim().toLowerCase();
  const tools = useToolSearch(can('/tools') && needle.length > 1 ? needle.slice(0, 128) : '');
  const commands: Command[] = [
    ...(needle ? namedCommands(data, now) : []),
    ...(data.runs.last?.data.runs.slice(0, needle ? undefined : 8) ?? []).map(
      (run): Command => ({
        group: 'Sessions',
        label: runTitle(run, now),
        hint: runStatus(run).label,
        icon: 'swarm',
        run: go(href(`/swarm/${encodeURIComponent(run.runId)}`)),
      }),
    ),
    ...(can('/connections')
      ? [{ group: 'Do something', label: 'Add a server', icon: 'server' as const, run: go(href('/connections/new')) }]
      : []),
    ...(can('/databases')
      ? [
          {
            group: 'Do something',
            label: 'Connect a database',
            icon: 'database' as const,
            run: go(href('/databases/new')),
          },
        ]
      : []),
    ...(can('/swarm?view=providers')
      ? [
          {
            group: 'Do something',
            label: 'Choose a model',
            icon: 'swarm' as const,
            run: go(href('/swarm', { view: 'providers' })),
          },
        ]
      : []),
    ...(canStop
      ? [{ group: 'Do something', label: 'Stop all agents', icon: 'stop' as const, run: () => askStop(null) }]
      : []),
    ...pages.map((item): Command => ({ group: 'Go to', label: item.label, icon: item.icon, run: go(href(item.path)) })),
  ];
  // Tools come last: they arrive later, and nothing already highlighted may move under the person.
  const shown: Command[] = [...matching(commands, text), ...toolCommands(tools.items, data)];
  const current = Math.min(picked, Math.max(0, shown.length - 1));
  const choose = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    onChoose();
    command.run();
  };

  return (
    <Modal class="command" aria-label="Search and commands" onClose={onClose}>
      <div class="command-search">
        <Icon name="search" />
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="command-list"
          aria-activedescendant={shown.length ? `command-${current}` : undefined}
          aria-label="Search or type a command"
          placeholder="Search or type a command"
          value={text}
          onInput={(event) => {
            setText(event.currentTarget.value);
            setPicked(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const step = event.key === 'ArrowDown' ? 1 : -1;
              const next = (current + step + shown.length) % Math.max(1, shown.length);
              setPicked(next);
              document.getElementById(`command-${next}`)?.scrollIntoView({ block: 'nearest' });
            } else if (event.key === 'Enter') {
              event.preventDefault();
              choose(shown[current]);
            }
          }}
        />
        <kbd>Esc</kbd>
        <button type="button" class="ghost command-close" onClick={onClose}>
          Close
        </button>
      </div>
      <div id="command-list" role="listbox" aria-label="Results" class="command-list">
        {shown.map((command, index) => (
          <>
            {command.group !== shown[index - 1]?.group ? (
              <p class="nav-group" role="presentation">
                {command.group}
              </p>
            ) : null}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: the input holds focus and handles the keys (combobox pattern). */}
            {/* biome-ignore lint/a11y/useFocusableInteractive: options are reached through aria-activedescendant. */}
            <div
              key={`${command.group}:${command.label}:${index}`}
              id={`command-${index}`}
              role="option"
              aria-selected={index === current}
              class="command-item"
              onMouseMove={() => setPicked(index)}
              onClick={() => choose(command)}
            >
              <Icon name={command.icon} />
              <span class="one-line" dir="auto">
                {command.label}
              </span>
              {command.hint ? <span class="meta">{command.hint}</span> : null}
            </div>
          </>
        ))}
        {tools.failed ? <p class="empty-state">Tools could not be searched just now.</p> : null}
        {shown.length || tools.failed ? null : (
          <p class="empty-state">{tools.searching ? 'Searching tools…' : 'Nothing matches.'}</p>
        )}
      </div>
    </Modal>
  );
}
