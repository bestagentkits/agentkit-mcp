/** Agent faces drawn here, one for each place in a run: a color and a face of its own. */

const HUES = ['#437ba4', '#7a5bb5', '#1f8a70', '#b5622b', '#a8487a', '#5b6fc0', '#6f7f2e', '#b04a4a'];
const EYES = ['M8.5 12.5h.01M15.5 12.5h.01', 'M7.5 12.5h2M14.5 12.5h2', 'M7.5 13l1-1.5 1 1.5M14.5 13l1-1.5 1 1.5'];
const MOUTHS = ['M9 16.5q3 2 6 0', 'M9.5 16.5h5', 'M10 16q2 2.5 4 0z'];
const ANTENNAS = ['M12 6V3.5M12 3h.01', 'M9 6L7.5 3.5M15 6l1.5-2.5', 'M12 6V3h3', ''];

export function AgentAvatar({ index }: { index: number }) {
  const at = Math.max(0, index);
  return (
    <svg class="swarm-avatar" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="12" fill={HUES[at % HUES.length]} />
      <g stroke="#fff" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none">
        <path d={ANTENNAS[at % ANTENNAS.length]} />
        <rect x="5" y="7" width="14" height="12.5" rx={at % 2 ? 6 : 3} />
        <path d={EYES[at % EYES.length]} stroke-width="2" />
        <path d={MOUTHS[(at + Math.floor(at / 3)) % MOUTHS.length]} />
      </g>
    </svg>
  );
}
