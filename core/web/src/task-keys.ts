// Tasks' one key map: Mine, Delegated and All bind every key to the same action. J/K move, Enter opens the drawer, O the page, E done, X dismiss
// (close as cancelled), A assign, L later, M merges into another task, the left and right arrows hop to the next column, D shows the Done column;
// Shift+J or Shift+K ranks the task one place down or up its column; a number key moves the task to that column of the view,
// counted left to right (a view whose columns are the kernel's lanes, Delegated, has none to move to). Each view supplies its rows and actions.
import { useEffect, useRef } from "react";

export type TaskAction = "down" | "up" | "open" | "done" | "dismiss" | "assign" | "later" | "page" | "merge" | "rankDown" | "rankUp" | "left" | "right" | "showDone";

// L is Later, so the columns hop on the arrow keys.
export const KEYS: Readonly<Record<string, TaskAction>> = { j: "down", ArrowDown: "down", k: "up", ArrowUp: "up", Enter: "open", o: "page", e: "done", x: "dismiss", a: "assign", l: "later", m: "merge", ArrowLeft: "left", ArrowRight: "right", d: "showDone" };

/** What a key press means: an action, a column number (1-based), or nothing. J and K rank with Shift held, never by the letter's case (Caps Lock types J). */
export function keyOf(key: string, shift = false): { action: TaskAction } | { column: number } | null {
  if (/^[jk]$/i.test(key)) return { action: shift ? (key.toLowerCase() === "j" ? "rankDown" : "rankUp") : key.toLowerCase() === "j" ? "down" : "up" };
  const action = KEYS[key];
  if (action) return { action };
  const n = /^[1-9]$/.test(key) ? Number(key) : 0;
  return n ? { column: n } : null;
}

/** Another layer over the list (a dialog, a menu, the palette, the assign picker, the task page) takes the keys. */
const LAYERS = "dialog[open], .palette-backdrop, .popover, .ap-scrim, .tp-page, .drawer-backdrop:not(:has(.tasks-drawer))";

interface TaskKeysView {
  /** Every row on screen, in order: what J and K walk. */
  rows: string[];
  /** The row the keys are on. */
  at: string | null;
  setAt: (id: string) => void;
  /** Runs an action on a row; `anchor` is the row's element, for a menu or picker to open under. */
  act: (action: Exclude<TaskAction, "down" | "up" | "left" | "right">, id: string, anchor: HTMLElement | null) => void;
  /** The view's columns, left to right; a number key moves the row there. */
  columns: readonly string[];
  toColumn?: (id: string, column: string) => void;
  /** The row in the next column over (`dir` -1 left, 1 right) at about the same height, when there is one. */
  hop?: (id: string, dir: -1 | 1) => string | null;
  /** The drawer is open: J and K step it, Enter does nothing more. */
  drawer?: boolean;
}

/** A row's own open control (a list row's title button, a card's title): what focus follows. */
const OPEN = ".ui-digest-open, [data-open]";

const rowEl = (id: string) => document.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);

/** Binds the key map on `window` while `on`. The view is read fresh on every press. */
export function useTaskKeys(view: TaskKeysView, on = true) {
  const ref = useRef(view);
  ref.current = view;
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable) return;
      if (document.querySelector(LAYERS) || el.closest("#ask-aiden")) return;
      const k = keyOf(e.key, e.shiftKey);
      if (!k) return;
      const v = ref.current;
      // The row holding focus wins over the one J/K picked, so a click then a key acts on what was clicked.
      const focused = el.closest<HTMLElement>("[data-row]")?.dataset.row;
      const cur = focused && v.rows.includes(focused) ? focused : v.at && v.rows.includes(v.at) ? v.at : null;
      if ("action" in k && (k.action === "down" || k.action === "up")) {
        e.preventDefault();
        const i = cur ? v.rows.indexOf(cur) : -1;
        const next = v.rows[Math.min(v.rows.length - 1, Math.max(0, i < 0 ? (k.action === "down" ? 0 : v.rows.length - 1) : i + (k.action === "down" ? 1 : -1)))];
        if (!next) return;
        v.setAt(next);
        requestAnimationFrame(() => {
          const row = rowEl(next);
          row?.scrollIntoView?.({ block: "nearest" });
          if (!v.drawer) row?.querySelector<HTMLElement>(OPEN)?.focus({ preventScroll: true });
        });
        return;
      }
      if ("action" in k && k.action === "showDone") {
        e.preventDefault();
        return v.act("showDone", cur ?? "", null);
      }
      if ("action" in k && (k.action === "left" || k.action === "right")) {
        if (el.closest("[role=tablist], [role=menu], [role=listbox]")) return;
        const next = v.hop && (cur ? v.hop(cur, k.action === "left" ? -1 : 1) : v.rows[0] ?? null);
        if (!next) return;
        e.preventDefault();
        v.setAt(next);
        requestAnimationFrame(() => {
          const row = rowEl(next);
          row?.scrollIntoView?.({ block: "nearest" });
          if (!v.drawer) row?.querySelector<HTMLElement>(OPEN)?.focus({ preventScroll: true });
        });
        return;
      }
      if (!cur) return;
      if ("column" in k) {
        const col = v.columns[k.column - 1];
        if (!col || !v.toColumn) return;
        e.preventDefault();
        return v.toColumn(cur, col);
      }
      if (k.action === "open" && (v.drawer || (el.closest("button, a") && !el.matches(OPEN)))) return;
      e.preventDefault();
      v.act(k.action as Exclude<TaskAction, "down" | "up" | "left" | "right">, cur, rowEl(cur));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [on]);
}

/** The key hint beside the filters: the shared keys (Later only where the rows are the owner's), then this view's columns as number keys. */
export const hintOf = (columns: readonly string[], later = true, ranks = false): [string, string][] => [
  ["J K", "move"],
  ...(ranks ? [["⇧J ⇧K", "rank"] as [string, string]] : []),
  ["E", "done"],
  ["X", "dismiss"],
  ["A", "assign"],
  ...(later ? [["L", "later"] as [string, string]] : []),
  ...columns.map((c, i): [string, string] => [String(i + 1), c]),
];
