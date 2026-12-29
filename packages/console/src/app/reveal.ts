import { useEffect, useRef } from 'preact/hooks';

/**
 * A detail or form that opens away from what was clicked may be out of view: bring it on screen and
 * move focus to it, and return to what opened it on close. `open` names what is on screen now.
 *
 * Both moves wait a turn so they run after the shell's own focus move on a route change.
 */
export function useReveal(
  open: string | null | undefined,
  /** The element to show: the heading of the detail, or the first field of the form. */
  target: (key: string) => HTMLElement | null,
  /** What opened it, found again once it is closed. */
  opener: (key: string) => HTMLElement | null,
) {
  const previous = useRef<string | null>(null);
  useEffect(() => {
    const before = previous.current;
    previous.current = open ?? null;
    if (!open && !before) return;
    const timer = window.setTimeout(() => {
      if (open) show(target(open), 'start');
      else if (before) show(opener(before), 'center');
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);
}

/** Focus without the browser's own jump, then scroll; `scroll-margin-top` allows for the top bar. */
export function show(element: HTMLElement | null, block: ScrollLogicalPosition) {
  if (!element) return;
  if (!element.matches('a[href], button, input, select, textarea, summary')) element.tabIndex = -1;
  element.focus({ preventScroll: true });
  // A field of a form marked `revealed` brings the whole form, heading included.
  (element.closest('.revealed') ?? element).scrollIntoView({ block });
}

/** The link on the page with exactly this address. */
export function linkTo(address: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`a[href="${CSS.escape(address)}"]`);
}
