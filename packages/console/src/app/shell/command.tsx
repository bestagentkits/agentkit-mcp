import { useEffect, useRef, useState } from 'preact/hooks';
import { NAV, navListed, navLock } from '../app.js';
import { Icon, type IconName } from '../icons.js';
import { href, navigate } from '../router.js';
import { useConsole } from '../state.js';
import { runStatus, runTitle } from '../swarm.js';
import { useShellData } from './data.js';
import type { ShellProps } from './sidebar.js';

interface Command {
  group: string;
  label: string;
  hint?: string;
  icon: IconName;
  run: () => void;
}

/** Ctrl/⌘K: jump to a recent session, a page, or one of the few actions the shell can start. */
export function CommandPalette({ supported, canStop, askStop, onClose }: ShellProps & { onClose: () => void }) {
  const { session, capabilities } = useConsole();
  const data = useShellData();
  const [text, setText] = useState('');
  const [picked, setPicked] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    input.current?.focus();
    return () => opener?.focus?.();
  }, []);

  const pages = NAV.flatMap((section) => section.items).filter(
    (item) => navListed(item, capabilities?.modules) && !navLock(item, session.scopes, supported),
  );
  const can = (path: string) => pages.some((item) => item.path === path);
  const now = Date.now();
  const commands: Command[] = [
    ...(data.runs.last?.data.runs.slice(0, 8) ?? []).map(
      (run): Command => ({
        group: 'Sessions',
        label: runTitle(run, now),
        hint: runStatus(run).label,
        icon: 'swarm',
        run: () => navigate(href(`/swarm/${encodeURIComponent(run.runId)}`)),
      }),
    ),
    ...(can('/connections')
      ? [
          {
            group: 'Do something',
            label: 'Add a server',
            icon: 'server' as const,
            run: () => navigate(href('/connections/new')),
          },
        ]
      : []),
    ...(can('/swarm?view=providers')
      ? [
          {
            group: 'Do something',
            label: 'Choose a model',
            icon: 'swarm' as const,
            run: () => navigate(href('/swarm', { view: 'providers' })),
          },
        ]
      : []),
    ...(canStop
      ? [{ group: 'Do something', label: 'Stop all agents', icon: 'stop' as const, run: () => askStop(null) }]
      : []),
    ...pages.map(
      (item): Command => ({ group: 'Go to', label: item.label, icon: item.icon, run: () => navigate(href(item.path)) }),
    ),
  ];
  const needle = text.trim().toLowerCase();
  const shown = needle
    ? commands.filter(({ label, group }) => `${label} ${group}`.toLowerCase().includes(needle))
    : commands;
  const current = Math.min(picked, Math.max(0, shown.length - 1));
  const choose = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the click closes on the backdrop; Escape closes a dialog by itself.
    <dialog
      ref={dialog}
      class="command"
      aria-label="Search and commands"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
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
        {shown.length ? null : <p class="empty-state">Nothing matches.</p>}
      </div>
    </dialog>
  );
}
