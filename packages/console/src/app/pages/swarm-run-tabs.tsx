import type { ComponentChildren } from 'preact';

export interface Tab {
  id: string;
  label: string;
  /** Shown beside the label, such as a count or "open". */
  note?: string | number | undefined;
}

/** The arrow keys move along the tabs, Home and End go to the first and last. */
function nextTab(tabs: readonly Tab[], active: string, key: string): string | undefined {
  const at = tabs.findIndex(({ id }) => id === active);
  const to =
    key === 'ArrowRight'
      ? (at + 1) % tabs.length
      : key === 'ArrowLeft'
        ? (at + tabs.length - 1) % tabs.length
        : key === 'Home'
          ? 0
          : key === 'End'
            ? tabs.length - 1
            : -1;
  return tabs[to]?.id;
}

export function TabList({
  tabs,
  active,
  onSelect,
}: {
  tabs: readonly Tab[];
  active: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div
      class="swarm-tablist"
      role="tablist"
      aria-label="Parts of this session"
      onKeyDown={(event: KeyboardEvent) => {
        const next = nextTab(tabs, active, event.key);
        if (!next) return;
        event.preventDefault();
        onSelect(next);
        document.getElementById(`swarm-tab-${next}`)?.focus();
      }}
    >
      {tabs.map(({ id, label, note }) => (
        <button
          key={id}
          id={`swarm-tab-${id}`}
          type="button"
          role="tab"
          aria-selected={id === active}
          aria-controls={`swarm-pane-${id}`}
          tabIndex={id === active ? 0 : -1}
          onClick={() => onSelect(id)}
        >
          {label}
          {note === undefined ? null : <span class="swarm-tab-note">{note}</span>}
        </button>
      ))}
    </div>
  );
}

/** A part of the page that stays in place while another is shown, so nothing typed or opened is lost. */
export function TabPane({ id, active, children }: { id: string; active: string; children: ComponentChildren }) {
  return (
    <div
      class="swarm-pane"
      id={`swarm-pane-${id}`}
      role="tabpanel"
      aria-labelledby={`swarm-tab-${id}`}
      hidden={id !== active}
    >
      {children}
    </div>
  );
}
