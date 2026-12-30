import { useEffect, useRef } from 'preact/hooks';
import { renewLink } from '../app.js';
import type { Route } from '../router.js';
import { href } from '../router.js';
import { isCurrent, type ShellProps, useListed } from './sidebar.js';

/** Which heading each settings page sits under. */
const GROUPS: readonly { label: string; pages: readonly Route['page'][] }[] = [
  { label: 'You', pages: ['permission'] },
  { label: 'Swarm', pages: ['swarm', 'swarm_github', 'swarm_cloudflare'] },
  { label: 'Subscriptions', pages: ['subscriptions', 'devices'] },
];

/** The settings pages as a list beside the page, one line each; why one cannot be opened is said below. */
export function SettingsNav({ route, query, renewable, supported }: ShellProps) {
  const listed = useListed();
  const entries = listed('settings', supported).map(({ item, lock }) => {
    const renew = renewLink(item, lock, renewable);
    return { item, renew, why: renew ? 'Sign in again to enable' : lock };
  });
  const reasons = new Map<string, string[]>();
  for (const { item, why } of entries) if (why) reasons.set(why, [...(reasons.get(why) ?? []), item.label]);
  const row = useRef<HTMLDivElement>(null);
  /** The page last brought into the row, so that a later render leaves a person's own scrolling alone. */
  const brought = useRef('');
  // On a phone the pages are one scrolling row: the open one is brought into it, without moving the page. Its
  // neighbours arrive with what the gateway reports, so this looks again after every render.
  useEffect(() => {
    const box = row.current;
    const current = box?.querySelector('[aria-current="page"]');
    if (!box || !current) return;
    const at = `${current.getAttribute('href')} ${entries.length}`;
    if (at === brought.current) return;
    brought.current = at;
    const off = current.getBoundingClientRect().left - box.getBoundingClientRect().left;
    box.scrollLeft += off - (box.clientWidth - current.clientWidth) / 2;
  });
  return (
    <nav class="settings-nav" aria-label="Settings sections">
      <div class="settings-groups" ref={row}>
        {GROUPS.map((group) => {
          const own = entries.filter(({ item }) => group.pages.some((page) => item.pages.includes(page)));
          if (own.length === 0) return null;
          return (
            <div key={group.label}>
              <p class="nav-group" id={`settings-${group.label}`}>
                {group.label}
              </p>
              <ul aria-labelledby={`settings-${group.label}`}>
                {own.map(({ item, renew, why }) => (
                  <li key={item.path}>
                    {renew ? (
                      <a class="nav-link" href={renew} data-native="true" title={why ?? undefined}>
                        {item.label}
                        <span class="visually-hidden">: {why}</span>
                      </a>
                    ) : why ? (
                      <span class="nav-locked" aria-disabled="true" title={why}>
                        {item.label}
                        <span class="visually-hidden">: {why}</span>
                      </span>
                    ) : (
                      <a
                        class="nav-link"
                        href={href(item.path)}
                        aria-current={isCurrent(item, route, query) ? 'page' : undefined}
                      >
                        {item.label}
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
      {[...reasons].map(([why, labels]) => (
        <p key={why} class="settings-reason">
          {labels.join(', ')}: {why}
        </p>
      ))}
    </nav>
  );
}
