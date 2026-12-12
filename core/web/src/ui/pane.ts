// The behaviour of a side pane (SidePanel): slides in from the right, non-modal, Escape closes it and focus goes back to what
// opened it.
import { useEffect, useRef, useState } from "react";
import { overlayOpen, useGlobalKey } from "./keys";

/** The open panes, oldest first: one Escape closes one pane (the one holding focus, else the newest). */
const panes: HTMLElement[][] = [];

/** A pane that animates out before it unmounts, closes on Escape, and returns focus to its opener. */
export function usePane(open: boolean, onClose: () => void) {
  const [shown, setShown] = useState(open);
  const ref = useRef<HTMLElement>(null);
  if (open && !shown) setShown(true);
  const me = useRef<HTMLElement[]>([]);
  useEffect(() => {
    if (!open) return;
    const active = document.activeElement, opener = active instanceof HTMLElement ? active : null;
    const mine: HTMLElement[] = [];
    me.current = mine;
    panes.push(mine);
    if (ref.current) mine[0] = ref.current;
    const t = requestAnimationFrame(() => ref.current && (mine[0] = ref.current));
    return () => {
      cancelAnimationFrame(t);
      panes.splice(panes.indexOf(mine), 1);
      // Back to the opener only when focus was in the pane (a click elsewhere keeps its own focus).
      const at = document.activeElement;
      if (opener?.isConnected && (!at || at === document.body || ref.current?.contains(at))) opener.focus({ preventScroll: true });
    };
  }, [open]);
  // Escape is a modal layer's (a dialog, a drawer, the palette) unless focus is inside the pane.
  useGlobalKey(
    (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const focused = !!ref.current && ref.current.contains(document.activeElement);
      const anyFocused = panes.some((p) => p[0]?.contains(document.activeElement));
      if (!focused && (anyFocused || panes[panes.length - 1] !== me.current || overlayOpen())) return;
      e.preventDefault();
      onClose();
    },
    open,
    { on: "document" },
  );
  return {
    ref,
    shown,
    leaving: shown && !open,
    onAnimationEnd: (e: React.AnimationEvent) => e.target === e.currentTarget && !open && setShown(false),
  };
}
