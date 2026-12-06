// Small shared parts: a running agent's plan, the menu popover, a date step, icons and the credit line.
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PlanItem } from "./types";
import { addDays } from "./util";

/** A running agent's own task list: done, the one it's on, and what's next. */
export function Plan({ items }: { items: PlanItem[] }) {
  const done = items.filter((i) => i.state === "done").length;
  return (
    <ol className="plan" aria-label={`Task list, ${done} of ${items.length} done`}>
      {items.map((i, n) => (
        <li key={n} className={`plan-${i.state}`}>
          {i.text}
        </li>
      ))}
    </ol>
  );
}

/**
 * A menu opened from a button. It's drawn on the page itself, over everything (the drawer too), below
 * the button or above it when there's no room, and always inside the window: drawn inside a card, the
 * column's scroll box used to cut it off. Clicks inside still reach the button's own handlers (a portal
 * keeps React's event tree), so a card doesn't open when you pick something.
 */
export function Popover({ anchor, onClose, className, align = "end", stop, children }: { anchor: HTMLElement | null; onClose: () => void; className?: string; /** Which edge of the button the menu lines up with (it stays inside the window either way). */ align?: "start" | "end"; /** Keep clicks inside from reaching the clickable row behind (a portal keeps React's event tree). */ stop?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !anchor) return;
    const place = () => {
      const a = anchor.getBoundingClientRect();
      if (!a.width && !a.height) return; // the button is hidden for a moment: stay put
      const { width, height } = el.getBoundingClientRect();
      const m = 8;
      const left = Math.max(m, Math.min(align === "start" ? a.left : a.right - width, innerWidth - width - m));
      const below = a.bottom + 4;
      const above = a.top - 4 - height;
      const top = below + height <= innerHeight - m ? below : above >= m ? above : Math.max(m, innerHeight - height - m);
      setPos((p) => (p && p.left === left && p.top === top ? p : { left, top }));
    };
    place();
    const sizes = new ResizeObserver(place);
    sizes.observe(el);
    addEventListener("resize", place);
    addEventListener("scroll", place, true);
    return () => {
      sizes.disconnect();
      removeEventListener("resize", place);
      removeEventListener("scroll", place, true);
    };
  }, [anchor, align]);
  // A menu opened from the keyboard takes focus (the drawer's Tab trap would otherwise keep it on the button).
  useEffect(() => {
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) el.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const outside = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && !anchor?.contains(e.target as Node) && close.current();
    // The menu's own keys: arrows walk its items, Tab stays in it and leaves back to the button at either end, and
    // Escape closes the menu only, not the task behind it.
    const controls = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex="0"]')];
    const keys = (e: KeyboardEvent) => {
      const el = ref.current;
      if (!el || !el.contains(e.target as Node)) return;
      const items = controls(el);
      const at = items.indexOf(e.target as HTMLElement);
      // In a text field the arrows, Home and End belong to the caret and to the field's own list handling.
      const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      if (e.key === "Escape") {
        e.stopPropagation();
        close.current();
        anchor?.focus();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !typing) {
        if (!items.length) return;
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        items[(at + step + items.length) % items.length]?.focus();
      } else if ((e.key === "Home" || e.key === "End") && !typing) {
        if (!items.length) return;
        e.preventDefault();
        items[e.key === "Home" ? 0 : items.length - 1]?.focus();
      } else if (e.key === "Tab") {
        // Focus stays among the menu's own controls and, past either end, goes back to the button: never into the
        // drawer behind the portal, where a keyboard user would be lost.
        const next = at + (e.shiftKey ? -1 : 1);
        if (at < 0 || next < 0 || next >= items.length) {
          e.preventDefault();
          close.current();
          anchor?.focus();
        } else if (items[next] !== document.activeElement) {
          e.preventDefault();
          items[next]!.focus();
        }
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", keys, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", keys, true);
    };
  }, [anchor]);
  // A row that opens a drawer on click must not see a click that landed in its menu: the menu is portaled, so its
  // clicks still travel the React tree to the row.
  const inside = stop ? { onClick: (e: ReactMouseEvent) => e.stopPropagation(), onPointerDown: (e: ReactPointerEvent) => e.stopPropagation() } : {};
  return createPortal(
    <div ref={ref} className={`menu popover${className ? ` ${className}` : ""}`} role="menu" style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }} {...inside}>
      {children}
    </div>,
    document.body,
  );
}

/**
 * A menu's date step: a day from tomorrow on (the board's timezone), or from `min` when a menu takes today, and the
 * button that takes it.
 */
export function DateForm({ today, action, primary, min, onPick }: { today: string; action: string; primary?: boolean; /** The earliest day it takes; tomorrow unless a menu wants today too. */ min?: string; onPick: (date: string) => void }) {
  const [date, setDate] = useState("");
  return (
    <form className="menu-date" onSubmit={(e) => (e.preventDefault(), date && onPick(date))}>
      <input type="date" autoFocus min={min ?? addDays(today, 1)} value={date} onChange={(e) => setDate(e.target.value)} aria-label="Date" />
      <button type="submit" className={`btn${primary ? " primary" : ""}`} disabled={!date}>
        {action}
      </button>
    </form>
  );
}

export const CloseIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);
export const PlusIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
    <path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);

/** A small "Powered by AidenHQ" credit with a link to the project, shown by default. */
const AIDENHQ_REPO = "https://github.com/Aiden-HQ/AidenHQ";
export function PoweredBy() {
  return (
    <p className="powered-by">
      <a href={AIDENHQ_REPO} target="_blank" rel="noopener noreferrer">
        Powered by AidenHQ
      </a>
    </p>
  );
}
