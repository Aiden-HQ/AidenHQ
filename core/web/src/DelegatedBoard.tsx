// The Board layout of Tasks (Tasks.tsx): a view's sections as columns, one card per task. Delegated's cards sit in the kernel's
// lane; Mine's and All's are the owner's own, dragged between columns. A card shows the one line its state needs, and a click
// opens the same drawer as a list row. The assignee on a card is the control that hands the task on (AssignPicker.tsx).
import { Fragment, useState } from "react";
import { AssignTrigger } from "./AssignTrigger";
import { BUCKETS, type Board, type Card, type WorkCard } from "./kernel-tasks";
import { assignable, filerOf, personOf, progressOf, shortName, sourceOf, waitingOf } from "./own-tasks";
import { Button, Monogram, Segmented, Tag } from "./ui";
import { hueClass } from "./ui/hue";
import { Icon } from "./ui/icons";
import { ago } from "./util";

export type LayoutMode = "list" | "board";

/** A view's List | Board choice, kept per browser under its own key; `fallback` until picked. */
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

const stop = (e: React.SyntheticEvent) => e.stopPropagation();

/** What opens the assign picker from a card or row: the chip's own anchor. */
export type AssignOpen = (card: Card, anchor: HTMLElement) => void;

const Project = ({ board, c }: { board: Board; c: Card }) => {
  const name = c.projectId ? board.projects.find((p) => p.id === c.projectId)?.name : undefined;
  return name ? <span className={`aw-proj ${hueClass(name)}`}>{name}</span> : null;
};

/** An agent's task: its lane's words (a failed one offers Try again), who holds it, and how long. */
export function BoardCard({ c, board, active, onOpen, onAssign, assigning, onRetry, queuedBadge }: { c: WorkCard; board: Board; active: boolean; onOpen: () => void; onAssign: AssignOpen; assigning?: string; onRetry: () => void; queuedBadge?: boolean }) {
  const who = personOf(board.assignees, c.assignee, c.assigneeName);
  const done = c.lane === "done_today";
  const tone = done ? "done" : c.failed || c.lane === "blocked" ? "bad" : c.lane === "working" ? "working" : c.lane === "needs_you" ? "wait" : "idle";
  // The card's one line points at what it is about: the card that waits on the owner, the run that failed, the task it waits on.
  const at = c.attention;
  const parent = c.parent ? [...board.work, ...BUCKETS.flatMap((b) => board.buckets[b]), ...board.done].find((x) => x.id === c.parent) : undefined;
  return (
    <article className={`aw-card p-${c.priority}${done ? " done" : ""}${c.lane === "needs_you" ? " wait" : ""}${active ? " active" : ""}`} data-row={c.id} title={c.identifier} onClick={onOpen}>
      {c.projectId && <div className="aw-top"><Project board={board} c={c} /></div>}
      <button type="button" className="aw-title" data-open onClick={(e) => (stop(e), onOpen())}>
        {c.title}
      </button>
      <div className={`aw-status ${tone}`}>
        <i className={c.lane === "working" ? "live" : undefined} aria-hidden />
        <span>{progressOf(c)}</span>
        {queuedBadge && c.lane === "queued" && <Tag>Queued</Tag>}
        {c.failed && <Button size="sm" className="aw-retry" onClick={(e) => (stop(e), onRetry())}>Try again</Button>}
      </div>
      {(at?.approval || at?.run || at?.blocker || parent) && (
        <div className="aw-links">
          {at?.approval && <a href={`#/approvals/${at.approval}`} onClick={stop}>Review the card</a>}
          {at?.run && <a href={`#/r/${at.run}`} onClick={stop}>See why it failed</a>}
          {at?.blocker && <a href={`#/t/${at.blocker.identifier}`} title={at.blocker.title} onClick={stop}>Waiting on {at.blocker.title}</a>}
          {parent && <a href={`#/t/${parent.identifier}`} title={parent.title} onClick={stop}>Part of {parent.title}</a>}
        </div>
      )}
      <div className="aw-foot">
        {who && assignable(c) ? <AssignTrigger who={who} open={assigning === c.id} label={`Reassign ${c.title}, now ${shortName(who)}`} onOpen={(a) => onAssign(c, a)} /> : who && <><Monogram name={who.name} size={18} /><span className="aw-who">{shortName(who)}</span></>}
        <span className="aw-sp" />
        <span className="aw-age" title={c.lane === "working" ? "Running for" : done ? "Closed" : "Last activity"}>{ago(c.working?.since ?? c.closedAt ?? c.activityAt)}</span>
      </div>
    </article>
  );
}

/** One of the owner's own tasks as a card: what it waits on or where it came from, who filed it, and the Assign control. */
export function MineCard({ c, board, active, onOpen, onAssign, assigning, onDone }: { c: Card; board: Board; active: boolean; onOpen: () => void; onAssign: AssignOpen; assigning?: string; onDone: () => void }) {
  const wait = waitingOf(c);
  const from = filerOf(board.assignees, c.filedBy);
  // A finished task (a search's Done column) is read-only: no drag, no Done, nothing to hand over.
  const open = assignable(c);
  return (
    <article
      className={`aw-card mine p-${c.priority}${open ? "" : " done"}${active ? " active" : ""}`}
      data-row={c.id}
      title={c.identifier}
      draggable={open}
      onDragStart={(e) => (e.dataTransfer.setData("text/plain", c.id), (e.dataTransfer.effectAllowed = "move"))}
      onClick={onOpen}
    >
      {(c.projectId || c.carried) && (
        <div className="aw-top">
          <Project board={board} c={c} />
          {c.carried ? <span className="aw-carried">Carried {c.carried}d</span> : null}
        </div>
      )}
      <button type="button" className="aw-title" data-open onClick={(e) => (stop(e), onOpen())}>
        {c.title}
      </button>
      {(wait ?? sourceOf(c).name) && (
        <div className={`aw-status${wait ? " wait" : ""}`}>
          <i aria-hidden />
          <span>{wait ?? sourceOf(c).name}</span>
        </div>
      )}
      <div className="aw-foot">
        {open && (
          <button type="button" className="ap-assign" aria-haspopup="dialog" aria-expanded={assigning === c.id} aria-label={`Assign ${c.title}`} onClick={(e) => (stop(e), onAssign(c, e.currentTarget))} onPointerDown={stop}>
            <Icon name="plus" size={12} /> Assign
          </button>
        )}
        {from && <span className="aw-from">from {shortName(from)}</span>}
        <span className="aw-sp" />
        {open && (
          <Button className="aw-hov" size="sm" onClick={(e) => (stop(e), onDone())}>
            <Icon name="check" size={14} /> Done
          </Button>
        )}
        <span className="aw-age">{ago(c.createdAt)}</span>
      </div>
    </article>
  );
}

export type Column<C> = { id: string; name: string; cards: C[]; hint?: string; /** Quick add, under the header. */ add?: React.ReactNode; /** Above the cards (Today's carried-over bar). */ note?: React.ReactNode };

/** Where a dragged card would land among a column's cards: before the first card whose middle is below the pointer, or last (null); `keep` while the pointer is on the marker itself. */
const placeIn = (e: React.DragEvent<HTMLElement>, keep: string | null | undefined): string | null | undefined => {
  const target = e.target as HTMLElement;
  if (target.closest(".aw-gap")) return keep;
  const lane = target.closest(".aw-lane");
  const rows = lane ? [...lane.querySelectorAll<HTMLElement>("[data-row]")] : [];
  const below = rows.find((r) => {
    const b = r.getBoundingClientRect();
    return e.clientY < b.top + b.height / 2;
  });
  return below?.dataset.row ?? null;
};

/** A view's sections as columns, in the list's order (one at a time on a phone, picked from the tabs). `onDrop` lets cards be dragged between them
 * and, in a column `ranks` names, to a place among its cards. */
export function BoardColumns<C extends Card>({ columns, phone, onPhone, narrowed, expanded, onFlip, limit, card, onDrop, droppable, ranks }: {
  columns: Column<C>[];
  /** The column a phone shows now (tasks.css, one at a time below 861px), owned by the page so J/K can move it with the
   * selection and the keys never act on a card in a hidden column. */
  phone: string;
  onPhone: (id: string) => void;
  narrowed: boolean;
  expanded: Set<string>;
  onFlip: (id: string) => void;
  limit: number;
  card: (c: C) => React.ReactNode;
  /** A dragged card's id landed on this column; `at` is the column's header, where a follow-up question can open. `before`: the card it was dropped above (null: last), only in a ranked column. */
  onDrop?: (card: string, to: string, at: HTMLElement, before: string | null | undefined) => void;
  /** Which columns take a drop; every column when left out. */
  droppable?: (column: string) => boolean;
  /** Whether cards in this column keep an order the owner sets by dropping between them. */
  ranks?: (column: string) => boolean;
}) {
  const on = columns.some((c) => c.id === phone) ? phone : columns[0]?.id;
  const [over, setOver] = useState<string | null>(null);
  // The gap a drag is over in a ranked column: before this card, or at the end (null).
  const [gap, setGap] = useState<string | null | undefined>(undefined);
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
        {columns.map(({ id, name, cards, hint, add, note }) => {
          const cut = !expanded.has(id) && !narrowed && cards.length > limit;
          const drops = onDrop && (!droppable || droppable(id)) ? onDrop : undefined;
          return (
            <section
              key={id}
              className={`aw-lane l-${id}${id === on ? " on" : ""}${over === id ? " over" : ""}`}
              aria-label={name}
              onDragOver={drops && ((e) => (e.preventDefault(), setOver(id), setGap((g) => (ranks?.(id) ? placeIn(e, g) : undefined))))}
              onDragLeave={drops && ((e) => !e.currentTarget.contains(e.relatedTarget as Node) && (setOver(null), setGap(undefined)))}
              onDrop={drops && ((e) => (e.preventDefault(), setOver(null), setGap(undefined), drops(e.dataTransfer.getData("text/plain"), id, e.currentTarget.querySelector<HTMLElement>(".aw-lane-h")!, ranks?.(id) ? placeIn(e, gap) : undefined)))}
            >
              <header className="aw-lane-h">
                <h2>{name}</h2>
                <span className="aw-n">{cards.length}</span>
                {hint && <span className="aw-hint">{hint}</span>}
              </header>
              {add}
              {note}
              <div className="aw-cards">
                {cards.length ? (
                  <>
                    {(cut ? cards.slice(0, limit) : cards).map((c) => (
                      <Fragment key={c.id}>
                        {over === id && gap === c.id && <div className="aw-gap" aria-hidden />}
                        {card(c)}
                      </Fragment>
                    ))}
                    {over === id && gap === null && <div className="aw-gap" aria-hidden />}
                  </>
                ) : (
                  <p className="aw-empty-lane">{narrowed ? "No matches." : "Nothing here."}</p>
                )}
              </div>
              {cut && <button type="button" className="aw-more" onClick={() => onFlip(id)}>Show all {cards.length}</button>}
              {expanded.has(id) && !narrowed && cards.length > limit && <button type="button" className="aw-more" onClick={() => onFlip(id)}>Show fewer</button>}
            </section>
          );
        })}
      </div>
    </>
  );
}
