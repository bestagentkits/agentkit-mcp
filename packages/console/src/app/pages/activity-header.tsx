import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { InputEvent } from '../components.js';
import { WINDOW_PRESETS } from '../format.js';

/**
 * The page header of the two explorers: the title, the Filter toggle, the time window (applied at
 * once) and the page's own actions. It stays a direct child of <main>.
 */
export function ExplorerHeader({
  title,
  hours,
  onHours,
  filtersId,
  filtersOpen,
  onToggle,
  children,
}: {
  title: string;
  hours: number;
  onHours: (hours: number) => void;
  filtersId: string;
  filtersOpen: boolean;
  onToggle: () => void;
  children: ComponentChildren;
}) {
  return (
    <div class="panel-head">
      <h1>{title}</h1>
      <button type="button" class="ghost" aria-expanded={filtersOpen} aria-controls={filtersId} onClick={onToggle}>
        Filter
      </button>
      <select
        aria-label="Window"
        value={String(hours)}
        onChange={(event: InputEvent) => onHours(Number(event.currentTarget.value))}
      >
        {WINDOW_PRESETS.map((preset) => (
          <option key={preset.hours} value={String(preset.hours)}>
            {preset.label}
          </option>
        ))}
      </select>
      {children}
    </div>
  );
}

// The open incidents as the Health page last read them; unknown until it has.
let openIncidents = 0;
const watchers = new Set<(count: number) => void>();

/** Tell the Health tab how many incidents the page's own answer holds. */
export function publishIncidentCount(count: number) {
  openIncidents = count;
  for (const watch of watchers) watch(count);
}

/** The count beside the Health tab; nothing while none is known. */
export function IncidentBadge() {
  const [count, setCount] = useState(openIncidents);
  useEffect(() => {
    watchers.add(setCount);
    setCount(openIncidents);
    return () => {
      watchers.delete(setCount);
    };
  }, []);
  return count ? (
    <span class="nav-badge">
      {count}
      <span class="visually-hidden"> open incidents</span>
    </span>
  ) : null;
}
