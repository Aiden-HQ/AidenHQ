// Home's Needs you list from the keyboard: J/K move, Enter opens the row's drawer, E does the row's main action, X dismisses,
// S puts it off until later. Bound on the window only while Home is mounted; the keys do nothing until J/K or a click picked
// a row; every key is off while typing, with a modifier, or while focus is in Ask Aiden, a drawer, a dialog or the ⌘K palette.
import { useEffect, useRef, useState } from "react";
import type { NeedRow } from "./kernel-home";
import { asks } from "./ApprovalCard";

/** A row's key: ids are task ids for most kinds and a decision's id for an approval, so the kind is part of it. */
export const needKey = (r: NeedRow) => `${r.kind}:${r.id}`;
/** The id of the row's element on the page. */
export const needDom = (r: NeedRow) => `need-${r.kind}-${r.id}`;
/** Where the row goes: a card to its own page in Home's drawer (which reads the write), every other kind to its task. */
export const needHref = (r: NeedRow) => (r.kind === "approval" ? `#/approvals/${r.decision.id}` : `#/t/${r.task.id}`);
/** The row's Later reference: a card is put off by its decision, every other kind by its task. */
export const laterRef = (r: NeedRow) => (r.kind === "approval" ? `decision:${r.id}` : `task:${r.task.id}`);

const firstLine = (s: string) => s.trim().split("\n", 1)[0] ?? "";
/** An ask with one single-choice question: answered on the row. */
export const oneTap = (row: Extract<NeedRow, { kind: "answer" }>) => row.questions.length === 1 && !row.questions[0]!.multi && row.options.length > 0;
/** What the row asks, in Home's words; the agent page shows the same line as Home does. */
export function needText(row: NeedRow): string {
  return row.kind === "open" ? "Waiting for your reply"
    // With one-tap options the row says the question they answer, not only the ask's lead-in.
    : row.kind === "answer" ? (oneTap(row) ? row.questions[0]!.question : firstLine(row.question.text)) || row.task.title
    : row.kind === "approval" ? `Approve ${asks(row.decision)}?`
    : row.kind === "failed" ? `Couldn't finish: ${row.task.title}`
    : `Did it arrive? ${row.task.title}`;
}

/** What E does to a row: mark an open task done, retry failed work; null opens the drawer (a card is approved only where its
 * whole request shows, an answer is words, and a delivery is the owner's check). */
export function doneAction(row: NeedRow): "done" | "retry" | null {
  return row.kind === "open" ? "done" : row.kind === "failed" ? "retry" : null;
}
/** X closes an open task as cancelled. */
const dismissable = (row: NeedRow) => row.kind === "open";

const typing = (el: Element | null) => !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el as HTMLElement).isContentEditable);
// A menu portaled to the page (a row's Later) is its own layer: its keys belong to it, never to Home's rows. It is tested by
// its presence, not only by focus: a click on its heading or blank space can leave focus on the body with the menu still open.
const AWAY = "#ask-aiden, dialog[open], .palette, .drawer-backdrop, .menu.popover";
const LAYER = "dialog[open], .palette, .drawer-backdrop, .menu.popover";
const CONTROL = "button, a[href], summary, [role=button], [role=link]";

type Opts = { open: (r: NeedRow) => void; done: (r: NeedRow) => void; dismiss: (r: NeedRow) => void; later: (r: NeedRow) => void };

/** `on`: Home is the page in front (an overlay over it, a task or a run, takes the keys). */
export function useNeedsKeys(rows: NeedRow[], opts: Opts, on = true): { at: string | null; setAt: (key: string | null) => void } {
  const [pick, setPick] = useState<string | null>(null);
  const at = pick && rows.some((r) => needKey(r) === pick) ? pick : null;
  const ref = useRef({ rows, opts, at, on });
  ref.current = { rows, opts, at, on };
  // The picked row left the list (answered elsewhere, put off): nothing is picked.
  useEffect(() => {
    if (pick && !at) setPick(null);
  }, [pick, at]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e.target as Element) || typing(document.activeElement)) return;
      if ((document.activeElement as HTMLElement | null)?.closest(AWAY) || document.querySelector(LAYER)) return;
      const { rows, opts, at, on } = ref.current;
      if (!on) return;
      const i = rows.findIndex((r) => needKey(r) === at);
      const k = e.key.toLowerCase();
      if (k === "j" || k === "k") {
        e.preventDefault();
        const next = rows[i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + (k === "j" ? 1 : -1)))];
        if (!next) return;
        setPick(needKey(next));
        requestAnimationFrame(() => document.getElementById(needDom(next))?.scrollIntoView?.({ block: "nearest" }));
        return;
      }
      const row = rows[i];
      if (!row) return;
      // A focused button or link keeps its own Enter.
      if (e.key === "Enter" && (e.target as Element | null)?.closest?.(CONTROL)) return;
      if (e.key === "Enter") return e.preventDefault(), opts.open(row);
      if (k === "e") return e.preventDefault(), opts.done(row);
      if (k === "x" && dismissable(row)) return e.preventDefault(), opts.dismiss(row);
      if (k === "s") return e.preventDefault(), opts.later(row);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return { at, setAt: setPick };
}
