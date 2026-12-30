/**
 * The one way anything that lies over the page is put away: dialogs, menus, the phone's sheet and the
 * questions asked in place. A press outside closes it, Escape closes the newest one, a navigation
 * closes it, and only a write in flight holds it open. Focus then goes back to what opened it.
 */
import { type ComponentChildren, createElement, type HTMLAttributes, type RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useLocation } from './router.js';

/** Where a press went down, came up or clicked. */
export interface Press {
  target: unknown;
  x: number;
  y: number;
}

/** One open thing. */
export interface Layer {
  holds(node: unknown): boolean;
  /** Whether the press was on the layer; a dialog tells its own backdrop apart. Defaults to `holds`. */
  pressed?(press: Press): boolean;
  busy(): boolean;
  dismiss(): void;
}

/** The open layers, the newest on top. */
export function layerStack() {
  const layers: Layer[] = [];
  return {
    open(layer: Layer): () => void {
      layers.push(layer);
      return () => {
        const at = layers.indexOf(layer);
        if (at >= 0) layers.splice(at, 1);
      };
    },
    has: (layer: Layer) => layers.includes(layer),
    /** Escape reaches the top layer only. False when nothing is open. */
    escape(): boolean {
      const top = layers.at(-1);
      if (top && !top.busy()) top.dismiss();
      return top !== undefined;
    },
    /**
     * The layers a press leaves behind: every part of it, from going down to the click, missed both the
     * layer and everything above it. A layer with a write in flight stays.
     */
    outside(presses: readonly Press[]): Layer[] {
      return layers.filter(
        (layer, at) =>
          !layer.busy() &&
          !presses.some(
            (press) =>
              (layer.pressed?.(press) ?? layer.holds(press.target)) ||
              layers.slice(at + 1).some((above) => above.holds(press.target)),
          ),
      );
    },
  };
}

const stack = layerStack();
/** The control last clicked: not every browser focuses a button that is clicked. */
let clicked: HTMLElement | null = null;

if (typeof document !== 'undefined') {
  let down: Press | null = null;
  let up: Press | null = null;
  const at = (event: MouseEvent): Press => ({ target: event.target, x: event.clientX, y: event.clientY });
  document.addEventListener(
    'pointerdown',
    (event) => {
      down = at(event);
      up = null;
    },
    true,
  );
  document.addEventListener(
    'pointerup',
    (event) => {
      up = at(event);
    },
    true,
  );
  document.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted) return;
      // A key press clicks without a pointer: only what it clicked counts.
      const presses = [at(event), ...(event.detail === 0 ? [] : [down, up])].filter((press) => press !== null);
      down = up = null;
      clicked = (event.target as Element).closest<HTMLElement>('button, a, summary');
      const left = stack.outside(presses);
      // After the click has done its own work: what it opened stays, what it replaced is already gone.
      if (left.length) {
        window.setTimeout(() => {
          for (const layer of left) if (stack.has(layer)) layer.dismiss();
        });
      }
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      clicked = null;
      if (event.key !== 'Escape' || event.isComposing || !stack.escape()) return;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  // Safari on a phone sends no click for a tap on plain content unless something around it listens.
  document.getElementById('app')?.addEventListener('click', () => {});
}

const HIDDEN = '[inert], details:not([open]) > :not(summary)';

function usable(node: HTMLElement | null | undefined): HTMLElement | null {
  return node?.isConnected && !node.matches(':disabled') && !node.closest(HIDDEN) && node.getClientRects().length > 0
    ? node
    : null;
}

/** Focus goes back to what opened a layer, unless the person has already gone on to something else. */
function restoreFocus(
  opener: HTMLElement | null,
  returnTo: (() => HTMLElement | null) | undefined,
  openedOn: string,
): void {
  const now = document.activeElement as HTMLElement | null;
  // A press on plain content focuses the content itself, which is not going on to anything; a navigation is.
  const moved = now !== document.body && (now?.id !== 'main' || window.location.href !== openedOn);
  if (moved && usable(now)) return;
  // A menu's item is out of reach once the menu closed: the menu's own button stands for it.
  const menu = opener?.closest('details:not([open])')?.querySelector<HTMLElement>(':scope > summary');
  const target = usable(returnTo?.()) ?? usable(opener) ?? usable(menu) ?? document.getElementById('main');
  target?.focus({ preventScroll: true });
}

export interface DismissOptions {
  /** A write is in flight: nothing closes the layer until it ends. */
  busy?: boolean;
  /** More places that count as part of the layer, as a selector. */
  inside?: string;
  /** Where focus goes back, when what opened the layer is gone by then. */
  returnTo?: () => HTMLElement | null;
  /** For a dialog, whose backdrop is part of its element. */
  pressed?: (press: Press) => boolean;
}

/** While `open`, `dismiss` is called on a press outside the returned ref's element, Escape or a navigation. */
export function useDismiss<T extends Element = HTMLElement>(
  open: boolean,
  dismiss: () => void,
  options: DismissOptions = {},
) {
  const node = useRef<T>(null);
  const latest = useRef({ ...options, dismiss });
  latest.current = { ...options, dismiss };
  const { key } = useLocation();
  const openedAt = useRef(key);

  useLayoutEffect(() => {
    if (!open) return;
    openedAt.current = key;
    const focused = document.activeElement === document.body ? null : (document.activeElement as HTMLElement | null);
    const opener = focused ?? clicked;
    const openedOn = window.location.href;
    const holds = (target: unknown) => {
      if (!(target instanceof Node)) return false;
      const { inside } = latest.current;
      return (
        node.current?.contains(target) === true ||
        (inside !== undefined && target instanceof Element && target.closest(inside) !== null)
      );
    };
    const close = stack.open({
      holds,
      pressed: (press) => latest.current.pressed?.(press) ?? holds(press.target),
      busy: () => latest.current.busy === true,
      dismiss: () => latest.current.dismiss(),
    });
    return () => {
      close();
      window.setTimeout(() => restoreFocus(opener, latest.current.returnTo, openedOn));
    };
  }, [open]);

  useEffect(() => {
    if (open && key !== openedAt.current && !latest.current.busy) latest.current.dismiss();
  }, [key]);

  return node;
}

/** A question asked in place. It is open for as long as it is rendered. */
export function Dismissable({
  tag,
  onDismiss,
  busy,
  inside,
  returnTo,
  children,
  ...attributes
}: {
  tag: 'div' | 'section' | 'fieldset';
  onDismiss: () => void;
  busy?: boolean;
  inside?: string;
  returnTo?: () => HTMLElement | null;
  children: ComponentChildren;
} & HTMLAttributes<HTMLElement>) {
  const node = useDismiss(true, onDismiss, { busy, inside, returnTo });
  return createElement(tag, { ...attributes, ref: node }, children);
}

/** A modal dialog: a press outside its box, Escape or a navigation closes it, unless a write is running. */
export function Modal({
  onClose,
  busy = false,
  children,
  ...attributes
}: {
  onClose: () => void;
  busy?: boolean;
  class: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  children: ComponentChildren;
}) {
  const mounted = useRef(false);
  const dialog: RefObject<HTMLDialogElement | null> = useDismiss<HTMLDialogElement>(true, onClose, {
    busy,
    pressed: (press): boolean => {
      const box = dialog.current;
      if (!box || press.target !== box) return box?.contains(press.target as Node) === true;
      const { left, right, top, bottom } = box.getBoundingClientRect();
      return press.x >= left && press.x <= right && press.y >= top && press.y <= bottom;
    },
  });
  useLayoutEffect(() => {
    const box = dialog.current;
    mounted.current = true;
    box?.showModal();
    return () => {
      mounted.current = false;
      box?.close();
    };
  }, []);
  return (
    <dialog
      {...attributes}
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClose={() => {
        // A browser may close a dialog without asking; one with a write in flight opens again.
        if (!mounted.current) return;
        if (busy) dialog.current?.showModal();
        else onClose();
      }}
    >
      {children}
    </dialog>
  );
}
