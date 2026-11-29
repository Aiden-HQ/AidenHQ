// Delegated's Board layout (Tasks.tsx): the list's four groups as columns, one card per task, read-only. A card sits where
// `delegatedOf` puts it (the list's own data, so list, board and tab count agree) and shows the one line its kernel lane needs,
// linked to what it names; a click opens the same drawer as a list row.
import { useState } from "react";
import { laneOf } from "./filters";
import type { DelegatedGroup } from "./own-tasks";
import type { Assignee, Board, ShownState, WorkCard } from "./types";
import { Monogram, Segmented } from "./ui";
import { hueClass } from "./ui/hue";
import { stateWords } from "./ui/TaskState";
import { ago, elapsed } from "./util";

export type DelegatedMode = "list" | "board";
const MODE_KEY = "aidenhq.tasks.delegated";

/** Delegated's List | Board choice, kept per browser; Board until picked. */
export function useDelegatedMode(): [DelegatedMode, (m: DelegatedMode) => void] {
  const [mode, set] = useState<DelegatedMode>(() => {
    try {
      return localStorage.getItem(MODE_KEY) === "list" ? "list" : "board";
    } catch {
      return "board";
    }
  });
  return [mode, (m) => (set(m), (() => { try { localStorage.setItem(MODE_KEY, m); } catch {} })())];
}

export const DelegatedSwitch = ({ mode, onChange }: { mode: DelegatedMode; onChange: (m: DelegatedMode) => void }) => (
  <Segmented label="Layout" value={mode} onChange={onChange} options={[["list", "List"], ["board", "Board"]] as const} />
);

const STUCK: Record<string, string> = { stalled_wait: "Stalled", unpolled: "No dispatcher", orphaned: "Nothing will wake it", unknown: "Stuck", history_expired: "History expired" };
const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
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

function BoardCard({ c, board, active, onOpen }: { c: WorkCard; board: Board; active: boolean; onOpen: () => void }) {
  const lane = laneOf(c);
  const who = holderName(c, board.assignees);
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
        <Monogram name={who} size={18} />
        <span className="aw-who">{who}</span>
        {c.crewIds.length > 0 && <span className="aw-crew" title={c.crewIds.map((id) => board.assignees.find((a) => a.key === id)?.name ?? "Agent").join(", ")}>+{c.crewIds.length}</span>}
        <span className="aw-sp" />
        <span className="aw-age" title={lane === "working" ? "Running for" : lane === "done" ? "Closed" : "Last activity"}>{age}</span>
      </div>
    </article>
  );
}

/** The list's four groups as columns, in the list's order (one at a time on a phone, picked from the tabs). */
export function DelegatedColumns({ columns, board, at, narrowed, expanded, onFlip, onOpen, limit, moreDone }: {
  columns: { id: DelegatedGroup; name: string; cards: WorkCard[] }[];
  board: Board;
  at: string | null;
  narrowed: boolean;
  expanded: Set<string>;
  onFlip: (id: string) => void;
  onOpen: (c: WorkCard) => void;
  limit: number;
  /** A search has more closed matches to read: the Done column offers them. */
  moreDone?: () => void;
}) {
  const [phone, setPhone] = useState<DelegatedGroup>("working");
  return (
    <>
      <nav className="aw-phone-tabs" role="tablist" aria-label="Columns">
        {columns.map(({ id, name, cards }) => (
          <button key={id} type="button" role="tab" className={`l-${id}`} aria-selected={id === phone} onClick={() => setPhone(id)}>
            <i aria-hidden />
            {name} <em>{cards.length}</em>
          </button>
        ))}
      </nav>
      <div className="aw-lanes">
        {columns.map(({ id, name, cards }) => {
          const cut = !expanded.has(id) && !narrowed && cards.length > limit;
          return (
            <section key={id} className={`aw-lane l-${id}${id === phone ? " on" : ""}`} aria-label={name}>
              <header className="aw-lane-h">
                <h2>{name}</h2>
                <span className="aw-n">{cards.length}</span>
              </header>
              <div className="aw-cards">
                {cards.length ? (cut ? cards.slice(0, limit) : cards).map((c) => <BoardCard key={c.id} c={c} board={board} active={at === c.id} onOpen={() => onOpen(c)} />) : <p className="aw-empty-lane">{narrowed ? "No matches." : "Nothing here."}</p>}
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
