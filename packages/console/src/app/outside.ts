import { useEffect, useRef } from 'preact/hooks';

export interface DismissOptions {
  /** A write is in flight: the confirmation stays until the answer is in. */
  busy?: boolean;
  /** Where the focus goes if it was in the confirmation. */
  returnTo?: () => HTMLElement | null;
}

/**
 * While `open`, `dismiss` is called on a press and release outside the returned ref's element, or on
 * Escape. A drag that starts or ends inside, and a touch that turns into a scroll, do not close it.
 */
export function useDismiss<T extends Element = HTMLElement>(
  open: boolean,
  dismiss: () => void,
  options: DismissOptions = {},
) {
  const node = useRef<T>(null);
  const latest = useRef({ ...options, dismiss });
  latest.current = { ...options, dismiss };
  useEffect(() => {
    if (!open) return;
    let pressedOutside = false;
    const outside = (event: Event) => !node.current?.contains(event.target as Node);
    const close = () => {
      const { busy, dismiss, returnTo } = latest.current;
      if (busy) return;
      // A press that moved the focus to another control keeps it there.
      const active = document.activeElement;
      const held = !active || active === document.body || active.id === 'main' || node.current?.contains(active);
      dismiss();
      if (held) {
        window.setTimeout(() => (returnTo?.() ?? document.getElementById('main'))?.focus({ preventScroll: true }), 0);
      }
    };
    const down = (event: PointerEvent) => {
      pressedOutside = outside(event);
    };
    const up = (event: PointerEvent) => {
      if (pressedOutside && outside(event)) close();
      pressedOutside = false;
    };
    const cancel = () => {
      pressedOutside = false;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) close();
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', cancel, true);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', cancel, true);
      document.removeEventListener('keydown', key);
    };
  }, [open]);
  return node;
}
