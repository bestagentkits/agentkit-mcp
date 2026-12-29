import { useEffect, useRef, useState } from 'preact/hooks';
import { versionLabel } from '../format.js';
import { Icon } from '../icons.js';
import { permissionModeLabel } from '../pages/permission-mode.js';
import { href } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { applyTheme, effectiveDark, readTheme, THEME_CHOICES, type ThemeChoice } from '../theme.js';
import { type ShellProps, useListed } from './sidebar.js';

/** Longer account names need the room the words "Stop all" would take. */
const SHORT_NAME = 9;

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
  const menu = useRef<HTMLDetailsElement>(null);
  const settings = listed('settings', props.supported).find(({ lock }) => !lock);

  // A click elsewhere, Escape or a navigation closes the menu.
  useEffect(() => {
    const close = (event: Event) => {
      const node = menu.current;
      if (!node?.open) return;
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !node.contains(event.target as Node)) {
        node.open = false;
        if (event instanceof KeyboardEvent) node.querySelector('summary')?.focus();
      }
    };
    document.addEventListener('click', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', close);
    };
  }, []);
  // Keyed by the address: the route object is new on every render, which would shut the menu at once.
  const address = `${window.location.pathname}${window.location.search}`;
  useEffect(() => {
    if (menu.current) menu.current.open = false;
  }, [address]);

  return (
    <div class="account-row">
      <details class="account" ref={menu} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary title={identity}>
          <span class="who-avatar" aria-hidden="true">
            {identity.trim().charAt(0).toUpperCase() || '?'}
          </span>
          <span class="visually-hidden">Account: </span>
          <span class="who-id" dir="auto">
            {identity}
          </span>
        </summary>
        <div class="account-menu">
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
      {/* A name longer than a few letters keeps its room; the button then shows its icon alone. */}
      <StopButton {...props} iconOnly={identity.length > SHORT_NAME} />
    </div>
  );
}

export function StopButton({ canStop, askStop, iconOnly }: ShellProps & { iconOnly?: boolean }) {
  if (!canStop) return null;
  return (
    <button
      type="button"
      class={iconOnly ? 'ghost icon-button stop-button' : 'ghost stop-button'}
      data-stop-agents
      onClick={(event) => askStop(event.currentTarget)}
    >
      <Icon name="stop" />
      {iconOnly ? <span class="visually-hidden">Stop all agents</span> : <span>Stop all</span>}
    </button>
  );
}
