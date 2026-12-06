/** System, light or dark theme. The choice is a non-secret preference kept in localStorage. */
export type ThemeChoice = 'system' | 'light' | 'dark';

export const THEME_KEY = 'akmcp-console-theme';
export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

export function parseTheme(value: string | null | undefined): ThemeChoice {
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function readTheme(): ThemeChoice {
  try {
    return parseTheme(window.localStorage.getItem(THEME_KEY));
  } catch {
    return 'system';
  }
}

/** Apply a choice to <html>: `system` defers to `prefers-color-scheme` through tokens.css. */
export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
  try {
    if (choice === 'system') window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Storage may be unavailable (private mode); the choice still applies to this page.
  }
}
