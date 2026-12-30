import type { SwarmRunView, SwarmTranscriptEntry } from '@agentkit-mcp/core/console-api';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { formatTime } from '../format.js';
import type { SwarmEvent } from '../swarm.js';
import { type Bar, ganttOf, place, stack } from '../swarm-gantt.js';
import { durationLabel } from '../swarm-transcript.js';

const LANES = ['state', 'reply', 'tool', 'mark'] as const;
/** The narrowest a bar is drawn, so that a short call can still be seen and clicked; also the height of a line. */
const TARGET = 24;
/** Before the chart is measured. */
const TRACK = 300;
const TICKS = [0, 0.25, 0.5, 0.75, 1];

/** The arrow keys move along one chart, so that Tab passes it in one step. */
function move(event: KeyboardEvent, keys: readonly string[], at: string): string | undefined {
  const index = keys.indexOf(at);
  const to = {
    ArrowRight: index + 1,
    ArrowDown: index + 1,
    ArrowLeft: index - 1,
    ArrowUp: index - 1,
    Home: 0,
    End: keys.length - 1,
  }[event.key];
  if (to === undefined) return;
  event.preventDefault();
  return keys[Math.min(keys.length - 1, Math.max(0, to))];
}

export function SwarmGantt({
  run,
  events,
  entries,
  now,
}: {
  run: SwarmRunView;
  events: readonly SwarmEvent[];
  entries: readonly SwarmTranscriptEntry[];
  now: number;
}) {
  const chart = ganttOf(run, events, entries, now);
  const [zoom, setZoom] = useState(1);
  const [picked, setPicked] = useState<string | null>(null);
  const bars = chart.rows.flatMap((row) => row.bars.map((bar) => ({ ...bar, key: `${row.id} ${bar.key}`, row })));
  const keys = bars.map(({ key }) => key);
  const current = bars.find(({ key }) => key === picked);
  const tabbable = current?.key ?? keys[0];
  const track = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(TRACK);
  const drawn = bars.length > 0;
  useLayoutEffect(() => {
    const axis = track.current;
    if (!axis) return;
    // A hidden chart has no width; it keeps the last one until it is shown.
    const measure = () => axis.clientWidth > 0 && setWidth(axis.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(axis);
    return () => observer.disconnect();
  }, [drawn]);
  if (bars.length === 0) return <p class="empty-state">Nothing to draw yet.</p>;

  /** Where a bar is drawn, in pixels. The lane of working and waiting keeps to its times. */
  const boxOf = (bar: Bar) => {
    const at = place(chart, bar.from, bar.to);
    const left = (at.left / 100) * width;
    // A moment is centered on its time and may reach into the room beside the track.
    if (bar.lane === 'mark') return { left: Math.min(width - 6, Math.max(6, left)) - TARGET / 2, width: TARGET };
    const wide = Math.max(TARGET, (at.width / 100) * width);
    return { left: Math.max(0, Math.min(left, width - wide)), width: wide };
  };
  const barOf = (bar: Bar, key: string, who: string, style: Record<string, string>) => {
    return (
      <button
        key={key}
        type="button"
        data-bar={key}
        class={`gantt-bar gantt-${bar.tone}${current?.key === key ? ' is-picked' : ''}`}
        style={style}
        tabIndex={key === tabbable ? 0 : -1}
        aria-label={`${who}: ${bar.label}. ${bar.detail}. Starts at ${durationLabel(bar.from - chart.start)}.`}
        onFocus={() => setPicked(key)}
        onPointerEnter={() => setPicked(key)}
        onClick={() => setPicked(key)}
        onKeyDown={(event) => {
          const next = move(event, keys, key);
          if (next === undefined) return;
          setPicked(next);
          const root = event.currentTarget.closest('.gantt');
          root?.querySelector<HTMLElement>(`[data-bar="${CSS.escape(next)}"]`)?.focus();
        }}
      />
    );
  };

  return (
    <div class="gantt">
      <div class="gantt-tools">
        <ul class="gantt-legend" aria-label="Colors of the chart">
          {[
            ['work', 'Working'],
            ['wait', 'Waiting'],
            ['tool', 'Tool call'],
            ['reply', 'Reply'],
            ['ok', 'Step'],
            ['error', 'Problem'],
          ].map(([tone, label]) => (
            <li key={tone}>
              <span class={`gantt-key gantt-${tone}`} aria-hidden="true" />
              {label}
            </li>
          ))}
        </ul>
        <label>
          Zoom{' '}
          <select value={zoom} onChange={(event) => setZoom(Number(event.currentTarget.value))}>
            <option value={1}>Whole run</option>
            <option value={3}>3×</option>
            <option value={10}>10×</option>
          </select>
        </label>
      </div>
      <section class="gantt-scroll" aria-label="Chart of who did what, and when" tabIndex={zoom > 1 ? 0 : -1}>
        <div class="gantt-canvas" style={{ width: `${zoom * 100}%` }}>
          <div class="gantt-axis" aria-hidden="true">
            <span />
            <div class="gantt-track" ref={track}>
              {TICKS.map((at) => (
                <span key={at} style={{ left: `${at * 100}%` }}>
                  {at === 0 ? 'Start' : durationLabel(Math.round((chart.end - chart.start) * at))}
                </span>
              ))}
            </div>
          </div>
          {chart.rows.map((row) => (
            <div key={row.id} class="gantt-row">
              <span class="gantt-name" title={row.title}>
                {row.title}
              </span>
              <div class="gantt-track">
                {row.bars.length === 0 ? <span class="meta">Not started yet</span> : null}
                {LANES.map((lane) => {
                  const inLane = row.bars.filter((bar) => bar.lane === lane);
                  if (inLane.length === 0) return null;
                  const boxes = lane === 'state' ? [] : inLane.map(boxOf);
                  const lines = stack(boxes);
                  const height = (Math.max(0, ...lines) + 1) * TARGET;
                  return (
                    <div key={lane} class={`gantt-lane gantt-lane-${lane}`} style={{ height: `${height}px` }}>
                      {inLane.map((bar, index) => {
                        const box = boxes[index];
                        const at = place(chart, bar.from, bar.to);
                        return barOf(
                          bar,
                          `${row.id} ${bar.key}`,
                          row.title,
                          box
                            ? {
                                left: `${box.left}px`,
                                width: `${box.width}px`,
                                // A moment fills its line; the other bars are lower than theirs.
                                top: `${(lines[index] ?? 0) * TARGET + (lane === 'mark' ? 0 : 4)}px`,
                              }
                            : { left: `${at.left}%`, width: `${at.width}%` },
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </section>
      <div class="gantt-detail">
        {current ? (
          <>
            <strong>{current.label}</strong>
            <span>{current.detail}</span>
            <span class="meta">
              {current.row.title} · {formatTime(current.from)}
            </span>
          </>
        ) : (
          <span class="meta">Point at a bar, or focus it and use the arrow keys, to see what happened.</span>
        )}
      </div>
    </div>
  );
}
