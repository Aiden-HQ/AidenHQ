// The parts of one task's detail that its three homes share: the Tasks slide-over, the task page and Home's drawer. One list of
// facts (`TaskFacts`) and one bar of actions (`TaskActions`, over tasks-state's `actions`); each home lays out its own shell.
import { useRef, useState, type ReactNode } from "react";
import { DateForm, Popover } from "./components";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { BUCKETS, type Board, type Card, type IssueView } from "./kernel-tasks";
import { filerOf, nextWeekOf, personOf, shortName } from "./own-tasks";
import type { TasksState } from "./tasks-state";
import { Button, Tag, Tags, buttonClass } from "./ui";
import { Icon } from "./ui/icons";
import { addDays, dayDate, todayIn, when } from "./util";
import "./tasks.css";

/** Later's places: Today, Tomorrow, Next week, Someday (no date) and any day from the date form. */
export function LaterItems({ timezone, onDate, onSomeday, done }: { timezone: string; onDate: (date: string) => void; onSomeday?: () => void; done: () => void }) {
  const [picking, setPicking] = useState(false);
  const today = todayIn(timezone);
  const tomorrow = addDays(today, 1);
  const week = nextWeekOf(today);
  const hint = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "short" });
  const pick = (f: () => void) => () => (done(), f());
  return (
    <>
      <button role="menuitem" onClick={pick(() => onDate(today))}><span>Today</span><span className="menu-hint">{hint(today)}</span></button>
      <button role="menuitem" onClick={pick(() => onDate(tomorrow))}><span>Tomorrow</span><span className="menu-hint">{hint(tomorrow)}</span></button>
      <button role="menuitem" onClick={pick(() => onDate(week))}><span>Next week</span><span className="menu-hint">{hint(week)}</span></button>
      {onSomeday && <button role="menuitem" onClick={pick(onSomeday)}><span>Someday</span></button>}
      {picking ? <DateForm today={today} min={today} action="Move" primary onPick={(d) => (done(), onDate(d))} /> : <button role="menuitem" onClick={() => setPicking(true)}><span>Pick a date…</span></button>}
    </>
  );
}

/** The Later button: the task's one scheduling control. */
export function LaterButton({ card, t, board, size }: { card: Card; t: TasksState; board: Board; size?: "sm" }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <div className={`menu-wrap${open ? " open" : ""}`}>
      <button ref={ref} type="button" className={buttonClass(undefined, size)} aria-haspopup="menu" aria-expanded={open} onClick={(e) => (e.stopPropagation(), setOpen(!open))}>
        Later <Icon name="chevron" size={12} />
      </button>
      {open && (
        <Popover anchor={ref.current} onClose={() => setOpen(false)}>
          <LaterItems timezone={board.timezone} onDate={(d) => void t.actions.later(card, d)} onSomeday={() => void t.actions.someday(card)} done={() => setOpen(false)} />
        </Popover>
      )}
    </div>
  );
}

/** Merge a task into another of yours: a find field over the owner's open tasks. */
function MergeButton({ card, targets, onPick }: { card: Card; targets: Card[]; onPick: (into: Card) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef<HTMLButtonElement>(null);
  const found = targets.filter((c) => c.id !== card.id && c.title.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 8);
  return (
    <div className={`menu-wrap${open ? " open" : ""}`}>
      <button ref={ref} type="button" className="btn" aria-haspopup="menu" aria-expanded={open} onClick={() => (setOpen(!open), setQ(""))}>Merge…</button>
      {open && (
        <Popover anchor={ref.current} onClose={() => setOpen(false)}>
          <input className="menu-find" autoFocus value={q} placeholder="Merge into…" aria-label="Find a task to merge into" onChange={(e) => setQ(e.target.value)} />
          {found.map((c) => <button key={c.id} role="menuitem" title={c.identifier} onClick={() => (setOpen(false), onPick(c))}><span>{c.title}</span></button>)}
          {!found.length && <p className="menu-empty">No task matches.</p>}
        </Popover>
      )}
    </div>
  );
}


const taskLink = (t: { identifier: string; title: string }) => <a href={`#/t/${t.identifier}`} title={t.title}>{t.identifier}</a>;

/**
 * A task's facts, the same rows wherever it opens. `task` is the card or the task read (a card knows everything but the parent and the
 * module lines, which `issue` adds); `assignee` replaces the assignee's name (the page and the slide-over reassign from it). `omit` names
 * the rows a host already says itself (the task page's header, label chips and repeat editor).
 */
export function TaskFacts({ task, issue, assignee, omit = [] }: { task: Card | { identifier: string; title: string }; issue?: IssueView | null; assignee?: ReactNode; omit?: string[] }) {
  const board = useQuery(QUERIES.board).data;
  const card = issue ?? ("assignee" in task ? task : undefined);
  const who = card && board ? personOf(board.assignees, card.assignee, card.assigneeName) : undefined;
  const filer = card && board ? filerOf(board.assignees, card.filedBy) : undefined;
  const project = card && board?.projects.find((p) => p.id === card.projectId)?.name;
  const rows: [string, ReactNode][] = [
    ["Assignee", assignee ?? (who ? shortName(who) : card?.assigneeName)],
    ["Project", project],
    ["Filed by", filer && shortName(filer)],
    ["Planned", card?.scheduled && dayDate(card.scheduled.date)],
    ["Created", card && when(card.createdAt)],
    ["Repeats", card?.recurring && (card.recurring.paused ? "Paused" : card.recurring.nextRunAt ? `Next ${when(card.recurring.nextRunAt)}` : "Yes")],
    ["Part of", issue?.parentRef && taskLink(issue.parentRef)],
    ["Labels", card?.labels.length ? <Tags>{card.labels.map((l) => <Tag key={l.name}>{l.name}</Tag>)}</Tags> : null],
    ["Task", taskLink(task)],
  ];
  return (
    <dl className="tk-fields">
      {rows.filter(([k, v]) => v && !omit.includes(k)).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      {issue?.lines.map((l) => <div key={l.id} className="tk-line-row"><dt>{l.label}</dt><dd className={l.tone ? `tk-line ${l.tone}` : undefined}>{l.text}</dd></div>)}
    </dl>
  );
}

/**
 * What the owner can do to a task they can act on: Done, Later, Merge, Try again, Stop and Dismiss, each through tasks-state's
 * `actions` (a toast with Undo, the board changed at once). `onLeave` runs first when the task leaves its list (Done, Dismiss, Merge: the
 * slide-over closes); `onSettled` runs after any action (the page reads the task again). `children` are the host's own buttons.
 */
export function TaskActions({ task, t, board, running, onLeave, onSettled, children }: {
  task: Card & { failed?: boolean; lane?: string | null };
  t: TasksState;
  /** Later and Merge need the board's inventory: without it they are left out. */
  board?: Board | null;
  /** The run Stop names: the one the task shows working, never whichever is current when it is pressed. */
  running?: string;
  onLeave?: () => void;
  onSettled?: () => void;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const act = (f: () => Promise<unknown>, leaves = false) => async () => {
    if (leaves) onLeave?.();
    setBusy(true);
    try {
      await f();
    } finally {
      setBusy(false);
    }
    onSettled?.();
  };
  const mine = task.assignee === "me";
  return (
    <>
      <Button variant="primary" disabled={busy} onClick={act(() => t.actions.done(task), true)}><Icon name="check" size={14} /> Done</Button>
      {mine && board && <LaterButton card={task} t={t} board={board} />}
      {mine && board && <MergeButton card={task} targets={BUCKETS.flatMap((b) => board.buckets[b])} onPick={(into) => void act(() => t.actions.merge(task, into), true)()} />}
      {task.failed && <Button disabled={busy} onClick={act(() => t.actions.retry(task))}>Try again</Button>}
      {task.lane === "working" && <Button variant="danger" disabled={busy || !running} onClick={act(async () => running && (await t.actions.stop(task, running)))}>Stop</Button>}
      {children}
      <Button disabled={busy} onClick={act(() => t.actions.dismiss(task), true)}>Dismiss</Button>
    </>
  );
}
