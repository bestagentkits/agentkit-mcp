import { useEffect, useState } from 'preact/hooks';
import { useDismiss } from '../dismiss.js';
import { versionLabel } from '../format.js';
import { Icon } from '../icons.js';
import { permissionModeLabel } from '../pages/permission-mode.js';
import { href } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { applyTheme, effectiveDark, readTheme, THEME_CHOICES, type ThemeChoice } from '../theme.js';
import { type ShellProps, useListed } from './sidebar.js';

const THEME_LABELS: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' };

const DARK = '(prefers-color-scheme: dark)';

function useTheme() {
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(DARK).matches);
  useEffect(() => {
    const media = window.matchMedia(DARK);
    const change = () => setSystemDark(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return {
    theme,
    /** What is on screen now, which "system" alone does not say. */
    dark: effectiveDark(theme, systemDark),
    choose(next: ThemeChoice) {
      setTheme(next);
      applyTheme(next);
    },
  };
}

/** The current permission mode, read when the menu is first opened. */
function PermissionRow({ open }: { open: boolean }) {
  const { client } = useConsole();
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (open) setAsked(true);
  }, [open]);
  const permissions = useResource(asked ? () => client.get('GET /permissions', {}) : null, [asked]);
  // Read again on each later opening: the mode is changed elsewhere.
  useEffect(() => {
    if (open && permissions.result) permissions.reload();
  }, [open]);
  const mode = permissions.result?.ok ? permissions.result.data.mode : undefined;
  return (
    <a class="menu-item" href={href('/settings/permission')}>
      <Icon name="approvals" />
      Permission mode
      {mode ? <span class="menu-value">{permissionModeLabel(mode).text}</span> : null}
    </a>
  );
}

export function AccountMenu(props: ShellProps) {
  const { identity, signOut } = props;
  const { capabilities } = useConsole();
  const listed = useListed();
  const { theme, dark, choose } = useTheme();
  const [open, setOpen] = useState(false);
  const permission = listed('settings', props.supported).find(
    ({ item, lock }) => item.path === '/settings/permission' && !lock,
  );
  const settings = listed('settings', props.supported).find(({ lock }) => !lock);
  const shut = () => {
    if (menu.current) menu.current.open = false;
    setOpen(false);
  };
  const summary = (): HTMLElement | null => menu.current?.querySelector('summary') ?? null;
  const menu = useDismiss<HTMLDetailsElement>(open, shut, { returnTo: summary });

  return (
    <div class="account-row">
      <details
        class="account"
        ref={menu}
        onToggle={(event) => setOpen(event.currentTarget.open)}
        onFocusOut={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && !menu.current?.contains(next)) shut();
        }}
      >
        <summary title={identity}>
          <span class="who-avatar" aria-hidden="true">
            {identity.trim().charAt(0).toUpperCase() || '?'}
          </span>
          <span class="visually-hidden">Account: </span>
          <span class="who-id" dir="auto">
            {identity}
          </span>
        </summary>
        {/* A link or a button that was chosen closes the menu, also one that leads to the page already open. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a key press on an item clicks it, which lands here. */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the items are links and buttons with their own keys. */}
        <div
          class="account-menu"
          onClick={(event) => {
            if (!(event.target as Element).closest('a, button')) return;
            shut();
            summary()?.focus();
          }}
        >
          <p class="account-name" dir="auto">
            {identity}
          </p>
          {/* Seen here, read as the group's name from the legend: a legend cannot sit above the track. */}
          <p class="nav-group" aria-hidden="true">
            Theme
          </p>
          <fieldset class="segmented">
            <legend class="visually-hidden">Theme</legend>
            {THEME_CHOICES.map((choice) => (
              <label key={choice}>
                <input type="radio" name="theme" checked={theme === choice} onChange={() => choose(choice)} />
                <span>{THEME_LABELS[choice]}</span>
              </label>
            ))}
          </fieldset>
          {settings ? (
            <a class="menu-item" href={href(settings.item.path)}>
              <Icon name="settings" />
              Settings
            </a>
          ) : null}
          {permission ? <PermissionRow open={open} /> : null}
          <button type="button" class="menu-item ghost sign-out" onClick={signOut}>
            <Icon name="sign-out" />
            Sign out
          </button>
          {capabilities ? (
            <p class="account-env">
              <span>{capabilities.server.environment} gateway</span>
              <span class="mono">{versionLabel(capabilities.server.version)}</span>
            </p>
          ) : null}
        </div>
      </details>
      <button
        type="button"
        class="ghost icon-button theme-toggle"
        title={dark ? 'Use the light theme' : 'Use the dark theme'}
        onClick={() => choose(dark ? 'light' : 'dark')}
      >
        <Icon name={dark ? 'sun' : 'moon'} />
        <span class="visually-hidden">Toggle theme</span>
      </button>
      <StopButton {...props} />
    </div>
  );
}

/** Always says what it does: a long account name gives up room for it, not the other way round. */
export function StopButton({ canStop, askStop }: ShellProps) {
  if (!canStop) return null;
  return (
    <button
      type="button"
      class="ghost stop-button"
      title="Stop all agents"
      data-stop-agents
      onClick={(event) => askStop(event.currentTarget)}
    >
      <Icon name="stop" />
      <span>Stop all</span>
    </button>
  );
}
