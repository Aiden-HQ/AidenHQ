// The Board layout of Tasks (Tasks.tsx): a tab's list sections as columns, one card per task. Delegated's cards are read-only and sit
// where `delegatedOf` puts them; Mine's are the owner's own, draggable between its sections. Both read the list's own data (so list,
// board and tab count agree); a card shows the one line its state needs, linked to what it names, and a click opens the same drawer
// as a list row. The assignee on a card is the control that hands the task to someone else (AssignPicker.tsx).
import { useState } from "react";
import { AssignTrigger, assignable } from "./AssignTrigger";
import { laneOf } from "./filters";
import { sourceOf, waitingOf } from "./own-tasks";
import type { Assignee, Board, Card, ShownState, WorkCard } from "./types";
import { Button, Monogram, Segmented } from "./ui";
import { hueClass } from "./ui/hue";
import { stateWords } from "./ui/TaskState";
import { ago, elapsed, shortName } from "./util";
import { Icon } from "./ui/icons";
import { cap } from "./format";

export type LayoutMode = "list" | "board";

/** A tab's List | Board choice, kept per browser under its own key; `fallback` until picked. */
export function useLayoutMode(key: string, fallback: LayoutMode): [LayoutMode, (m: LayoutMode) => void] {
  const [mode, set] = useState<LayoutMode>(() => {
    try {
      const v = localStorage.getItem(key);
      return v === "list" || v === "board" ? v : fallback;
    } catch {
      return fallback;
    }
  });
  // ignore: no storage: the mode isn't kept
  return [mode, (m) => (set(m), (() => { try { localStorage.setItem(key, m); } catch {} })())];
}

export const LayoutSwitch = ({ mode, onChange }: { mode: LayoutMode; onChange: (m: LayoutMode) => void }) => (
  <Segmented label="Layout" value={mode} onChange={onChange} options={[["list", "List"], ["board", "Board"]] as const} />
);

const STUCK: Record<string, string> = { stalled_wait: "Stalled", unpolled: "No dispatcher", orphaned: "Nothing will wake it", unknown: "Stuck", history_expired: "History expired" };
const stop = (e: React.SyntheticEvent) => e.stopPropagation();
const jobOf = (ref: string | undefined) => (ref?.startsWith("job:") ? ref.slice(4) : undefined);
const taskOf = (ref: string | undefined) => (ref?.startsWith("task:") ? ref.slice(5) : undefined);

const holderName = (c: WorkCard, crew: Assignee[]) => (!c.assignee ? "Unassigned" : c.assignee === "me" ? "You" : (crew.find((a) => a.key === c.assignee)?.name ?? "Removed agent"));

/** The amber or red callout: what the card waits on, linked to it. */
function Callout({ tone, head, body, href }: { tone: "needs" | "bad"; head: string; body?: string; href: string }) {
  return (
    <a className={`aw-callout ${tone}`} href={href} onClick={stop}>
      <b>{head}</b>
      {body && <q>{body}</q>}
    </a>
  );
}

function Status({ tone, text, live }: { tone: "working" | "wait" | "idle" | "done"; text: string; live?: boolean }) {
  return (
    <div className={`aw-status ${tone}`}>
      <i className={live ? "live" : undefined} aria-hidden />
      <span>{text}</span>
    </div>
  );
}

/** The one line a card's kernel lane needs, read from its attention entries and refs. */
function LaneLine({ c, s }: { c: WorkCard; s: ShownState | null }) {
  const lane = laneOf(c);
  const self = `#/t/${c.identifier}`;
  const named = (ref: string) => s?.refs?.[ref];
  if (!s) return <Status tone="idle" text="No reported state" />;
  if (lane === "needs_you") {
    const a = s.attention.find((x) => x.who === "owner")!;
    if (a.why === "card") return <Callout tone="needs" head="Needs you" body={`Your approval: ${named(a.ref) ?? "a card waits"}`} href={`#/approvals/${a.ref.replace(/^record:/, "")}`} />;
    if (a.why === "handback") return <Callout tone="needs" head="Needs you" body="Handed back to you" href={self} />;
    return <Callout tone="needs" head="Needs you" body={s.question ?? "Your answer"} href={self} />;
  }
  if (lane === "working") return <Status tone="working" text={s.stage ?? "Working"} live />;
  if (lane === "blocked") {
    const failed = s.attention.find((x) => x.why === "failed");
    if (failed?.ref === "no_reply") return <Callout tone="bad" head="Failed" body="Run ended without a reply" href={self} />;
    if (failed) return <Callout tone="bad" head="Failed" body={named(failed.ref) ? cap(named(failed.ref)!) : "The run failed"} href={jobOf(failed.ref) ? `#/r/${jobOf(failed.ref)}` : self} />;
    if (s.blocker) {
      const ident = named(s.blocker);
      return <Callout tone="bad" head={`Blocked by ${ident ?? "another task"}`} body={s.note} href={`#/t/${ident ?? taskOf(s.blocker)}`} />;
    }
    const stuck = s.attention.find((x) => x.who === "agent" && STUCK[x.why]);
    return <Callout tone="bad" head={stuck ? STUCK[stuck.why]! : "Blocked"} body={cap(stateWords(s).detail)} href={self} />;
  }
  if (lane === "done") return <Status tone="done" text={s.reason === "cancelled" ? "Stopped" : "Done"} />;
  return <Status tone={lane === "waiting" ? "wait" : "idle"} text={cap(stateWords(s).detail) || (lane === "waiting" ? "Waiting" : "Idle")} />;
}

/** What opens the assign picker from a card or row: the chip's own anchor. */
export type AssignOpen = (card: Card, anchor: HTMLElement) => void;

export function BoardCard({ c, board, active, onOpen, onAssign, assigning }: { c: WorkCard; board: Board; active: boolean; onOpen: () => void; onAssign: AssignOpen; assigning?: string }) {
  const lane = laneOf(c);
  const who = board.assignees.find((a) => a.key === c.assignee);
  const project = c.projectId ? board.projects?.find((p) => p.id === c.projectId)?.name : undefined;
  const age = lane === "working" && c.state ? elapsed(c.state.since) : ago(c.closedAt ?? c.activityAt);
  return (
    <article className={`aw-card p-${c.priority}${lane === "done" ? " done" : ""}${active ? " active" : ""}`} data-row={c.id} onClick={onOpen}>
      <div className="aw-top">
        <span className="aw-id">{c.identifier}</span>
        {project && <span className={`aw-proj ${hueClass(project)}`}>{project}</span>}
      </div>
      <button type="button" className="aw-title" onClick={(e) => (stop(e), onOpen())}>
        {c.title}
      </button>
      {c.parent && (
        <a className="aw-parent" href={`#/t/${c.parent}`} onClick={stop}>
          part of {c.parent}
        </a>
      )}
      <LaneLine c={c} s={c.state} />
      <div className="aw-foot">
        {who && assignable(c) ? <AssignTrigger who={who} open={assigning === c.id} label={`Reassign ${c.identifier}, now ${shortName(who)}`} onOpen={(a) => onAssign(c, a)} /> : <><Monogram name={holderName(c, board.assignees)} size={18} /><span className="aw-who">{holderName(c, board.assignees)}</span></>}
        {c.crewIds.length > 0 && <span className="aw-crew" title={c.crewIds.map((id) => board.assignees.find((a) => a.key === id)?.name ?? "Agent").join(", ")}>+{c.crewIds.length}</span>}
        <span className="aw-sp" />
        <span className="aw-age" title={lane === "working" ? "Running for" : lane === "done" ? "Closed" : "Last activity"}>{age}</span>
      </div>
    </article>
  );
}

/** One of the owner's own tasks as a card: what it waits on or where it came from, who filed it, and the Assign control. */
export function MineCard({ c, board, active, onOpen, onAssign, assigning, onDone, onDragStart }: { c: Card; board: Board; active: boolean; onOpen: () => void; onAssign: AssignOpen; assigning?: string; onDone: () => void; onDragStart: (e: React.DragEvent) => void }) {
  const project = c.projectId ? board.projects?.find((p) => p.id === c.projectId)?.name : undefined;
  const wait = waitingOf(c);
  const from = board.assignees.find((a) => a.key === c.filedBy);
  // A finished task (a search's Done column) is read-only: no drag, no Done, nothing to hand over.
  const open = assignable(c);
  return (
    <article className={`aw-card mine p-${c.priority}${open ? "" : " done"}${active ? " active" : ""}`} data-row={c.id} draggable={open} onDragStart={onDragStart} onClick={onOpen}>
      <div className="aw-top">
        <span className="aw-id">{c.identifier}</span>
        {project && <span className={`aw-proj ${hueClass(project)}`}>{project}</span>}
        {open && (
          <Button className="aw-hov" size="sm" onClick={(e) => (stop(e), onDone())}>
            <Icon name="check" size={14} /> Done
          </Button>
        )}
      </div>
      <button type="button" className="aw-title" onClick={(e) => (stop(e), onOpen())}>
        {c.title}
      </button>
      <div className={`aw-status${wait ? " wait" : ""}`}>
        <i aria-hidden />
        <span>{wait ?? sourceOf(c).name}</span>
      </div>
      <div className="aw-foot">
        {open && (
          <button type="button" className="ap-assign" aria-haspopup="dialog" aria-expanded={assigning === c.id} aria-label={`Assign ${c.identifier}`} onClick={(e) => (stop(e), onAssign(c, e.currentTarget))} onPointerDown={stop}>
            <Icon name="plus" size={12} /> Assign
          </button>
        )}
        {from && <span className="aw-from">from {shortName(from)}</span>}
        <span className="aw-sp" />
        <span className="aw-age">{ago(c.createdAt)}</span>
      </div>
    </article>
  );
}

/** A tab's sections as columns, in the list's order (one at a time on a phone, picked from the tabs). `onDrop` lets cards be dragged between them. */
export function BoardColumns<Id extends string, C extends Card>({ columns, start, phone, onPhone, narrowed, expanded, onFlip, limit, moreDone, card, onDrop }: {
  columns: { id: Id; name: string; cards: C[] }[];
  /** The column a phone starts on. */
  start: Id;
  /** The column a phone shows now (tasks.css, one at a time below 861px), owned by the page so J/K can move it with the
   * selection and the keys never act on a card in a hidden column. */
  phone: string;
  onPhone: (id: string) => void;
  narrowed: boolean;
  expanded: Set<string>;
  onFlip: (id: string) => void;
  limit: number;
  card: (c: C) => React.ReactNode;
  /** A search has more closed matches to read: the Done column offers them. */
  moreDone?: () => void;
  /** A dragged card's id landed on this column; `at` is the column's header, where a follow-up question can open. */
  onDrop?: (card: string, to: Id, at: HTMLElement) => void;
}) {
  // The column picked may not be a column here (the other tab's, or a Done column a search closed).
  const on = columns.some((c) => c.id === phone) ? phone : start;
  const [over, setOver] = useState<Id | null>(null);
  return (
    <>
      <nav className="aw-phone-tabs" role="tablist" aria-label="Columns">
        {columns.map(({ id, name, cards }) => (
          <button key={id} type="button" role="tab" className={`l-${id}`} aria-selected={id === on} onClick={() => onPhone(id)}>
            <i aria-hidden />
            {name} <em>{cards.length}</em>
          </button>
        ))}
      </nav>
      <div className="aw-lanes">
        {columns.map(({ id, name, cards }) => {
          const cut = !expanded.has(id) && !narrowed && cards.length > limit;
          return (
            <section
              key={id}
              className={`aw-lane l-${id}${id === on ? " on" : ""}${over === id ? " over" : ""}`}
              aria-label={name}
              onDragOver={onDrop && ((e) => (e.preventDefault(), setOver(id)))}
              onDragLeave={onDrop && ((e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(null))}
              onDrop={onDrop && ((e) => (e.preventDefault(), setOver(null), onDrop(e.dataTransfer.getData("text/plain"), id, e.currentTarget.querySelector<HTMLElement>(".aw-lane-h")!)))}
            >
              <header className="aw-lane-h">
                <h2>{name}</h2>
                <span className="aw-n">{cards.length}</span>
              </header>
              <div className="aw-cards">
                {cards.length ? (cut ? cards.slice(0, limit) : cards).map(card) : <p className="aw-empty-lane">{narrowed ? "No matches." : "Nothing here."}</p>}
              </div>
              {id === "done" && moreDone && <button type="button" className="aw-more" onClick={moreDone}>Show more</button>}
              {cut && <button type="button" className="aw-more" onClick={() => onFlip(id)}>Show all {cards.length}</button>}
              {expanded.has(id) && !narrowed && cards.length > limit && <button type="button" className="aw-more" onClick={() => onFlip(id)}>Show fewer</button>}
            </section>
          );
        })}
      </div>
    </>
  );
}
