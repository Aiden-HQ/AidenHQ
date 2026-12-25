// The board's global keys: whether a press is typing, whether a layer is open over the page, and one hook that subscribes a
// key handler. Each handler decides what its keys mean; this decides only when the page under a layer hears them.
import { useEffect, useRef } from "react";

/** Whether a key press landed where the person is typing (a field, a select or an editable block), so a shortcut stays out of it. */
export const isTyping = (el: EventTarget | null) => el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);

/** Every layer that takes the keys from what is under it: a dialog, the palette, a menu, the assign sheet, a drawer or the task page. */
const OVERLAY = "dialog[open], .palette-backdrop, .popover, .ui-menu-list, .ap-scrim, .drawer-backdrop";

/** Whether a layer is open over the caller; `own` matches the caller's own layer, which doesn't count. */
export const overlayOpen = (own?: string) => [...document.querySelectorAll(OVERLAY)].some((el) => !own || !el.matches(own));

/**
 * Calls the latest `handler` on every keydown while `when`, subscribed once per mount. `on` and `capture` keep each layer's
 * place in the order presses reach them: the page's keys on `window`, a pane's or drawer's on `document` (so they answer
 * Escape first and mark it handled), a menu's in the capture phase (so it stops the press before anything else hears it).
 */
export function useGlobalKey(handler: (e: KeyboardEvent) => void, when = true, { on = "window", capture = false }: { on?: "window" | "document"; capture?: boolean } = {}) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!when) return;
    const target = on === "window" ? window : document;
    const f = (e: Event) => e instanceof KeyboardEvent && ref.current(e);
    target.addEventListener("keydown", f, capture);
    return () => target.removeEventListener("keydown", f, capture);
  }, [when, on, capture]);
}
