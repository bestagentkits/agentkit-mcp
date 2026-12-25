import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { columnsFor, graphOf, NODE_HEIGHT, NODE_WIDTH, nextNode } from '../swarm-graph.js';
import type { Task } from '../swarm-tasks.js';
import { anchorOf } from './swarm-tasks.js';

/** The most characters one line of a node shows. The full words are its accessible name and tooltip. */
const LINE = 21;
const cut = (text: string) => (text.length > LINE ? `${text.slice(0, LINE - 1).trimEnd()}…` : text);

const ZOOM_STEP = 1.25;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 2;
/** The height inside the box around the graph: what the style sheet allows, less its border. */
const BOX_HEIGHT = 478;

/** How the tasks of a run depend on each other, drawn top to bottom. */
export function TaskGraph({ run, tasks }: { run: SwarmRunView; tasks: Task[] }) {
  const box = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  /** Null follows the width of the page, never above full size. */
  const [zoom, setZoom] = useState<number | null>(null);
  const [active, setActive] = useState<string | null>(null);
  /** The node under the pointer, whose arrows stand out without moving the stop for Tab. */
  const [hovered, setHovered] = useState<string | null>(null);
  /** The node an opened group sends the focus to, once it is drawn. */
  const [focusOn, setFocusOn] = useState<string | null>(null);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const graph = graphOf(run, tasks, columnsFor(width), open);
  const current = graph.nodes.some(({ id }) => id === active) ? active : (graph.nodes[0]?.id ?? null);
  const widthScale = width > 0 ? Math.min(1, width / graph.width) : 1;
  const scale = zoom ?? widthScale;
  const near = hovered ?? current;
  // Fitting a very large graph goes below the smallest zoom step; zooming from there must not jump.
  const step = (factor: number) => setZoom(Math.min(ZOOM_MAX, Math.max(Math.min(ZOOM_MIN, scale), scale * factor)));

  const focusNode = (id: string) => box.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`)?.focus();
  useLayoutEffect(() => {
    if (focusOn === null) return;
    focusNode(focusOn);
    setFocusOn(null);
  }, [focusOn]);

  const move = (at: number) => (event: KeyboardEvent) => {
    const next = nextNode(graph.nodes, at, event.key);
    const target = graph.nodes[next];
    if (next === at || !target) return;
    event.preventDefault();
    focusNode(target.id);
  };
  const expand = (key: string, first: string) => {
    setOpen(new Set([...open, key]));
    setActive(first);
    setFocusOn(first);
  };

  return (
    <>
      <p class="meta" id="swarm-graph-help">
        Arrows lead from a task to the ones that need it. Use the arrow keys to move between tasks, and Enter to see
        one.
      </p>
      <div class="actions swarm-graph-tools">
        <button type="button" onClick={() => step(1 / ZOOM_STEP)} disabled={scale <= ZOOM_MIN}>
          Zoom out
        </button>
        <button type="button" onClick={() => step(ZOOM_STEP)} disabled={scale >= ZOOM_MAX}>
          Zoom in
        </button>
        <button type="button" onClick={() => setZoom(Math.min(widthScale, BOX_HEIGHT / graph.height))}>
          Fit all
        </button>
        {open.size > 0 ? (
          <button type="button" onClick={() => setOpen(new Set())}>
            Group again
          </button>
        ) : null}
        <span class="meta" role="status">
          {Math.round(scale * 100)}%
        </span>
      </div>
      <section class="swarm-graph" ref={box} aria-label="Task graph" aria-describedby="swarm-graph-help">
        <svg
          width={Math.round(graph.width * scale)}
          height={Math.round(graph.height * scale)}
          viewBox={`0 0 ${graph.width} ${graph.height}`}
        >
          <title>How the tasks depend on each other</title>
          <defs>
            <marker id="swarm-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path class="swarm-graph-head" d="M0 0L8 4L0 8z" />
            </marker>
          </defs>
          <g>
            {graph.edges.map((edge) => (
              <path
                key={`${edge.from} ${edge.to}`}
                class={`swarm-graph-edge${edge.from === near || edge.to === near ? ' is-near' : ''}`}
                data-from={edge.from}
                data-to={edge.to}
                d={edge.path}
                marker-end="url(#swarm-arrow)"
              />
            ))}
          </g>
          {graph.nodes.map((node, index) => {
            const shared = {
              class: `swarm-graph-node tone-${node.tone}${node.members ? ' is-group' : ''}`,
              'data-node': node.id,
              tabIndex: node.id === current ? 0 : -1,
              'aria-label': node.spoken,
              onFocus: () => setActive(node.id),
              onPointerEnter: () => setHovered(node.id),
              onPointerLeave: () => setHovered(null),
            };
            const body = (
              <>
                <title>{node.spoken}</title>
                <rect x={node.x} y={node.y} width={NODE_WIDTH} height={NODE_HEIGHT} rx="8" />
                <text class="swarm-graph-name" x={node.x + 10} y={node.y + 22}>
                  {cut(node.name)}
                </text>
                <text class="swarm-graph-detail" x={node.x + 10} y={node.y + 40}>
                  {cut(node.detail)}
                </text>
              </>
            );
            const [first] = node.members ?? [];
            return first === undefined ? (
              <a
                key={node.id}
                {...shared}
                href={`#${encodeURIComponent(anchorOf({ id: node.id }))}`}
                onKeyDown={move(index)}
              >
                {body}
              </a>
            ) : (
              // biome-ignore lint/a11y/useSemanticElements: an HTML button cannot be drawn inside an SVG.
              <g
                key={node.id}
                {...shared}
                role="button"
                onClick={() => expand(node.id, first)}
                onKeyDown={(event: KeyboardEvent) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    expand(node.id, first);
                  } else move(index)(event);
                }}
              >
                {body}
              </g>
            );
          })}
        </svg>
      </section>
    </>
  );
}
