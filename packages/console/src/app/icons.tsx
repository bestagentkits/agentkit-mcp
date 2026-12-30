/**
 * The console's icon set: 16px line icons on a 24-unit grid, one stroke width, drawn in currentColor.
 * Icons are decoration next to a visible label, so each one is hidden from assistive technology.
 */
import logo from '../assets/agentkit-logo.png';

export type IconName =
  | 'overview'
  | 'audit'
  | 'traces'
  | 'telemetry'
  | 'health'
  | 'export'
  | 'connections'
  | 'approvals'
  | 'subscriptions'
  | 'store'
  | 'library'
  | 'discover'
  | 'tools'
  | 'devices'
  | 'swarm'
  | 'menu'
  | 'sign-out'
  | 'home'
  | 'inbox'
  | 'database'
  | 'server'
  | 'key'
  | 'activity'
  | 'settings'
  | 'search'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'stop'
  | 'pause'
  | 'play'
  | 'back'
  | 'more'
  | 'branch'
  | 'check-circle';

const PATHS: Record<IconName, string> = {
  database: 'M3 5c0-4 18-4 18 0s-18 4-18 0v14c0 4 18 4 18 0V5M3 12c0 4 18 4 18 0',
  store: 'M3 10l2-7h14l2 7a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0M5 13v8h14v-8M10 21v-5h4v5',
  library: 'M4 4v16M8 4v16M13 5l5-1 3 15-5 1z',
  discover: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M16 8l-3 6-5 2 2-6z',
  tools: 'M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
  devices: 'M11 17H3V4h17v5M6 20h5M14 11h7v10h-7z',
  overview: 'M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z',
  audit: 'M7 3h7l5 5v13H7zM14 3v5h5M10 12h6M10 16h6',
  traces: 'M4 6h9M7 12h10M10 18h10M4 4v4M7 10v4M10 16v4',
  telemetry: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  health: 'M3 12h4l2-5 4 10 2-5h6',
  export: 'M12 3v12M7 10l5 5 5-5M4 17v3h16v-3',
  connections:
    'M9 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 17a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM9 7h4a3 3 0 0 1 3 3v4M15 17h-4a3 3 0 0 1-3-3v-4',
  approvals: 'M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6zM9 12l2 2 4-4',
  subscriptions: 'M4 17a8 8 0 1 1 16 0M12 17l4-5M3 20h18',
  swarm:
    'M12 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM5 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM10.5 8.6L6.5 15.4M13.5 8.6l4 6.8M8 18h8',
  menu: 'M4 7h16M4 12h16M4 17h16',
  'sign-out': 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10',
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  inbox: 'M4 13l3-8h10l3 8v6H4zM4 13h5l1 3h4l1-3h5',
  server: 'M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01',
  key: 'M14 4a6 6 0 1 0-1.5 11.8L11 17.5H9v2H7v2H3v-4l7.200-7.2A6 6 0 0 1 14 4zM16 8h.01',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  settings: 'M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM16 16l5 5',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  monitor: 'M3 5h18v11H3zM9 20h6M12 16v4',
  stop: 'M7 7h10v10H7z',
  pause: 'M8 5v14M16 5v14',
  play: 'M8 5l11 7-11 7z',
  back: 'M15 6l-6 6 6 6',
  // Circles small enough that the stroke fills them: solid dots as heavy as the other icons.
  more: 'M4 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0M11 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0M18 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0',
  branch:
    'M7 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM7 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM17 10a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM7 8v8M17 10c0 4-10 2-10 6',
  'check-circle': 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
};

export function Icon({ name }: { name: IconName }) {
  return (
    <svg
      class="icon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The AgentKit logo (from the AgentKit repository). Decorative; the product name sits beside it. */
export function BrandMark() {
  return <img class="brand-mark" src={logo} alt="" width="28" height="28" />;
}
