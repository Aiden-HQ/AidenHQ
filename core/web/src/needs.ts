// Home's Needs you list from the keyboard: J/K move, Enter opens the row's drawer, E does the row's main action, X dismisses,
// S puts it off until later. Bound on the window only while Home is mounted; the keys do nothing until J/K or a click picked
// a row; every key is off while typing, with a modifier, or while focus is in Ask Aiden, a drawer, a dialog or the ⌘K palette.
import { useEffect, useState } from "react";
import type { NeedRow } from "./kernel-home";
import { stoppedFix } from "./run-fix";
import { isTyping, overlayOpen, useGlobalKey } from "./ui/keys";
import { closestTo } from "./util";

/** A row about one thing. A `stopped` row is about several tasks, and has no drawer and no Later. */
export type OneRow = Exclude<NeedRow, { kind: "stopped" }>;
/** The agents whose work a row is about. */
export const needAgents = (r: NeedRow): string[] => (r.kind === "stopped" ? r.tasks.map((t) => t.agent) : r.agent ? [r.agent.key] : []);
/** A row's key: ids are task ids for most kinds and a decision's id for an approval, so the kind is part of it. */
export const needKey = (r: NeedRow) => `${r.kind}:${r.id}`;
/** The id of the row's element on the page. */
export const needDom = (r: NeedRow) => `need-${r.kind}-${r.id}`;
/** Where the row goes: a card to its own page in Home's drawer (which reads the write), a module's question to the chat it is asked in, every other kind to its task. */
export const needHref = (r: NeedRow): string => (r.kind === "stopped" ? (stoppedFix(r)?.href ?? `#/t/${r.tasks[0]?.id ?? ""}`) : r.kind === "approval" ? `#/approvals/${r.decision.id}` : r.kind === "question" && r.agent ? `#/agents/t/${r.agent.key}/c/${r.task.id}` : r.task ? `#/t/${r.task.id}` : "#/");
/** The row's Later reference: a card is put off by its decision, a module's question by its own id, a delivery by its write, every other kind by its task. */
export const laterRef = (r: OneRow) => (r.kind === "approval" ? `decision:${r.id}` : r.kind === "delivery" ? `write:${r.write}` : r.kind === "question" ? `question:${r.id}` : `task:${r.task.id}`);
/** An ask with one single-choice question: answered on the row. */
export const oneTap = (row: Extract<NeedRow, { kind: "answer" }>) => row.questions.length === 1 && !row.questions[0]!.multi && row.options.length > 0;
/** What the row asks, in the kernel's words; the agent page shows the same line as Home does. */
export const needText = (row: NeedRow): string => row.title;

/** What E does to a row: mark an open task done, retry failed work; null opens the drawer (a card is approved only where its
 * whole request shows, an answer is words, and a delivery is the owner's check). */
export function doneAction(row: NeedRow): "done" | "retry" | null {
  return row.kind === "open" ? "done" : row.kind === "failed" ? "retry" : null;
}
/** X closes an open task as cancelled. */
const dismissable = (row: NeedRow) => row.kind === "open";

const CONTROL = "button, a[href], summary, [role=button], [role=link]";

type Opts = { open: (r: NeedRow) => void; done: (r: NeedRow) => void; dismiss: (r: NeedRow) => void; later: (r: OneRow) => void };

/** `on`: Home is the page in front (an overlay over it, a task or a run, takes the keys). */
export function useNeedsKeys(rows: NeedRow[], opts: Opts, on = true): { at: string | null; setAt: (key: string | null) => void } {
  const [pick, setPick] = useState<string | null>(null);
  const at = pick && rows.some((r) => needKey(r) === pick) ? pick : null;
  // The picked row left the list (answered elsewhere, put off): nothing is picked.
  useEffect(() => {
    if (pick && !at) setPick(null);
  }, [pick, at]);
  useGlobalKey((e) => {
    if (!on || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || isTyping(document.activeElement)) return;
    // A layer (a row's Later menu, a drawer) is tested by its presence, not only by focus: a click on its heading or blank space can
    // leave focus on the body with it still open.
    if (document.activeElement?.closest("#ask-aiden") || overlayOpen()) return;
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
    if (e.key === "Enter" && closestTo(e.target, CONTROL)) return;
    if (e.key === "Enter") return e.preventDefault(), opts.open(row);
    if (k === "e") return e.preventDefault(), e.repeat ? undefined : opts.done(row);
    if (k === "x" && dismissable(row)) return e.preventDefault(), opts.dismiss(row);
    if (k === "s" && row.kind !== "stopped") return e.preventDefault(), opts.later(row);
  });
  return { at, setAt: setPick };
}
