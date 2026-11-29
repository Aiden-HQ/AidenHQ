// Assign or reassign a task: the one picker behind every assignee chip, the Assign… action and the A key. A popover under its
// trigger (flipped above when there is no room), a bottom sheet on a phone. Picking applies at once, except a task of yours
// handed to an agent and a task an agent is working on, which ask first (an optional note; reassigning a working task stops
// its run). The caller applies the pick (`onAssign`) and tells the owner with a toast and Undo.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Popover } from "./components";
import { laneOf } from "./filters";
import type { Assignee, Board, Card } from "./types";
import { Person } from "./AssignTrigger";
import { Button, Kbd } from "./ui";
import { Icon } from "./ui/icons";
import { shortName } from "./util";

const STOP = new Set(["the", "and", "for", "with", "that", "this", "your", "from", "into", "agent", "agents", "task", "tasks", "work", "after", "about", "when", "what", "then", "have", "will", "make", "each", "every", "other"]);
const stem = (w: string) => (w.length > 4 ? w.replace(/(ing|es|ed|s)$/, "") : w);
const wordsOf = (s: string) => new Set((s.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w)).map(stem));

/** The agent whose routing description shares the most words with the task's title, and the word: a hint, never a decision. */
export function suggestFor(title: string, agents: Assignee[]): { agent: Assignee; hit: string } | undefined {
  const t = wordsOf(title);
  let best: { agent: Assignee; hit: string; n: number } | undefined;
  for (const agent of agents) {
    const hits = [...wordsOf(agent.role ?? "")].filter((w) => t.has(w));
    if (hits.length && (!best || hits.length > best.n)) best = { agent, hit: hits[0]!, n: hits.length };
  }
  return best && { agent: best.agent, hit: best.hit };
}

interface Opt { key: string; who: Assignee; role: string; active: number; current: boolean; why?: string }

export function AssignPicker({ card, anchor, board, mobile, onAssign, onClose }: {
  card: Card;
  anchor: HTMLElement;
  board: Board;
  mobile: boolean;
  /** `to`: "me" or an agent's key. */
  onAssign: (to: string, note?: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [hi, setHi] = useState(0);
  const [chosen, setChosen] = useState<Assignee | null>(null);
  // The arrows were used: the highlighted row shows even where nothing hovers (a phone with a keyboard).
  const [kb, setKb] = useState(false);
  const [note, setNote] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const holder = board.assignees.find((a) => a.key === card.assignee);
  const reassign = !!holder && holder.kind !== "me";
  // A live run, whatever lane the task shows (a running task that also needs the owner is in "Waiting on you").
  const working = reassign && (laneOf(card) === "working" || card.state?.reason === "job_running");
  const agents = board.assignees.filter((a) => a.kind !== "me");
  const me = board.assignees.find((a) => a.kind === "me");

  const sections = useMemo(() => {
    const active = new Map<string, number>();
    for (const c of board.work) if (c.assignee && !c.closedAt && laneOf(c) === "working") active.set(c.assignee, (active.get(c.assignee) ?? 0) + 1);
    const q = query.trim().toLowerCase();
    const found = (a: Assignee) => !q || a.name.toLowerCase().includes(q) || (a.role ?? "").toLowerCase().includes(q);
    const opt = (a: Assignee, why?: string): Opt => ({ key: a.key, who: a, role: a.role ?? "", active: active.get(a.key) ?? 0, current: a.key === card.assignee, why });
    const hint = q ? undefined : suggestFor(card.title, agents.filter((a) => a.key !== card.assignee));
    return {
      suggested: hint && [opt(hint.agent, `Matches “${hint.hit}”${hint.agent.role ? ` · ${hint.agent.role}` : ""}`)],
      you: me && card.assignee !== "me" && (!q || "you".includes(q) || "back on your list".includes(q)) ? [opt(me)] : [],
      agents: agents.filter((a) => found(a) && a.key !== hint?.agent.key).map((a) => opt(a)),
    };
  }, [board.work, board.assignees, card.assignee, card.title, query]);
  const flat = [...(sections.suggested ?? []), ...sections.you, ...sections.agents];
  const pickable = flat.filter((o) => !o.current);
  const at = Math.min(hi, pickable.length - 1);
  useEffect(() => void list.current?.querySelector("[data-hi]")?.scrollIntoView({ block: "nearest" }), [at, query]);

  const asks = (to: Assignee) => (card.assignee === "me" && to.kind !== "me") || working;
  const finish = (to: Assignee, words?: string) => (onAssign(to.key, words?.trim() || undefined), onClose());
  const pick = (o: Opt) => (asks(o.who) ? setChosen(o.who) : finish(o.who));
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") (e.preventDefault(), setKb(true), pickable.length && setHi((at + (e.key === "ArrowDown" ? 1 : pickable.length - 1)) % pickable.length));
    else if (e.key === "Enter" && pickable[at]) (e.preventDefault(), pick(pickable[at]!));
  };

  const row = (o: Opt) => {
    const on = !o.current && pickable[at]?.key === o.key;
    return (
      <button key={o.key} type="button" role="menuitem" className={`ap-opt${o.why ? " sugg" : ""}`} disabled={o.current} data-hi={on || undefined} onMouseMove={() => !o.current && setHi(pickable.indexOf(o))} onClick={() => pick(o)}>
        <Person who={o.who} size={22} />
        {o.why ? (
          <span className="ap-two"><b>{shortName(o.who)}</b><small>{o.why}</small></span>
        ) : (
          <span className="ap-line"><b>{shortName(o.who)}</b><small>{o.who.kind === "me" ? "Back on your list" : o.role}</small></span>
        )}
        {o.current ? <span className="ap-tick" aria-label="Current assignee"><Icon name="check" size={14} /></span> : o.active > 0 ? <span className="ap-meta">{o.active} active</span> : <span />}
      </button>
    );
  };

  const body = chosen ? (
    <div className="ap-confirm">
      <div className="ap-to"><Person who={chosen} size={22} /><span>{reassign ? "Reassign" : "Assign"} to <b>{shortName(chosen)}</b></span></div>
      {working ? (
        <p className="ap-warn">{shortName(holder)} is working on this now. Reassigning stops that run.{chosen.kind !== "me" && ` ${shortName(chosen)} starts with the task's instructions and ${shortName(holder)}'s notes so far.`}</p>
      ) : (
        <p>{shortName(chosen)} starts from the task's description. Add a note to say what you want first.</p>
      )}
      {chosen.kind !== "me" && (
        <textarea
          autoFocus={!mobile}
          rows={3}
          value={note}
          placeholder={`Add a note for ${shortName(chosen)} (optional)`}
          aria-label="Note for the new assignee"
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && (e.preventDefault(), finish(chosen, note))}
        />
      )}
      <div className="ap-btns">
        <Button onClick={() => (setChosen(null), setNote(""))}>Back</Button>
        <Button variant="primary" autoFocus={chosen.kind === "me" && !mobile} onClick={() => finish(chosen, note)}>{working ? "Stop and reassign" : "Assign"}</Button>
      </div>
    </div>
  ) : (
    <>
      <div className="ap-head"><b>{reassign ? "Reassign" : "Assign"}</b><span className="ap-id">{card.identifier}</span></div>
      <label className="ap-q">
        <Icon name="search" size={14} />
        <input autoFocus={!mobile} value={query} placeholder="Find an agent" aria-label="Find an agent" spellCheck={false} autoComplete="off" onChange={(e) => (setQuery(e.target.value), setHi(0))} onKeyDown={keys} />
        {!mobile && <Kbd>esc</Kbd>}
      </label>
      <div className="ap-list" ref={list} data-kb={kb || undefined}>
        {sections.suggested && <><div className="ap-sec">Suggested</div>{sections.suggested.map(row)}<div className="ap-rule" /></>}
        {sections.you.map(row)}
        {sections.you.length > 0 && sections.agents.length > 0 && <div className="ap-rule" />}
        {sections.agents.map(row)}
        {!flat.length && <p className="ap-empty">No agent matches.</p>}
      </div>
    </>
  );

  return mobile ? (
    <Sheet title={`${reassign ? "Reassign" : "Assign"} ${card.identifier}`} onClose={onClose}>{body}</Sheet>
  ) : (
    <Popover anchor={anchor} onClose={onClose} className="ap">{body}</Popover>
  );
}

/** A phone's bottom sheet: the same list, full width, one finger tall rows. Escape or a tap outside closes it. */
function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const close = useRef(onClose);
  close.current = onClose;
  const box = useRef<HTMLDivElement>(null);
  // Focus moves into the sheet and stays there (Tab wraps), and goes back to the trigger when it closes.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    box.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return e.stopPropagation(), close.current();
      if (e.key !== "Tab" || !box.current) return;
      const f = [...box.current.querySelectorAll<HTMLElement>("button:not([disabled]), input, textarea")];
      const at = f.indexOf(document.activeElement as HTMLElement);
      const next = f[(at + (e.shiftKey ? -1 : 1) + f.length) % f.length];
      if (next && (at < 0 || at === (e.shiftKey ? 0 : f.length - 1))) (e.preventDefault(), next.focus());
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return createPortal(
    <div className="ap-scrim" onClick={onClose}>
      <div className="ap-sheet" ref={box} tabIndex={-1} role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <span className="ap-grab" aria-hidden />
        {children}
      </div>
    </div>,
    document.body,
  );
}
