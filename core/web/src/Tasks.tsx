// Tasks: Mine (the owner's tasks by section: New, Today, Upcoming, Later), Delegated (the agents' tasks by the kernel's lane),
// Planning (the owner's five planning buckets as columns, with drag and quick add) and All (one board: Needs attention, then the
// planning buckets with the agents' working and queued work in Today and their done today in Done), each as a list or a board
// where its view allows one; Scheduled is the fifth tab (Scheduled.tsx). One key map for all four (task-keys.ts). A click or
// Enter opens the slide-over drawer; the drawer's "Open task" is the whole task page (Drawer.tsx). Every write goes through
// tasks-state.ts, with its toast and Undo.
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AssignPicker } from "./AssignPicker";
import { AssignTrigger } from "./AssignTrigger";
import { DateForm, Popover, useClampedOverflow } from "./components";
import { BoardCard, BoardColumns, LayoutSwitch, MineCard, useLayoutMode, type AssignOpen } from "./DelegatedBoard";
import { AnswerForm } from "./AnswerForm";
import { answerTask, BUCKETS, BUCKET_NAMES, prefixOf, StaleAnswer, tasksApi, type Board, type Bucket, type Card, type IssueView, type WorkCard } from "./kernel-tasks";
import { cap } from "./format";
import { Markdown } from "./markdown";
import { cronText } from "./settings-format";
import { DELEGATED, NEW_ROWS, SECTIONS, assignable, cardsOf, delegatedCount, delegatedOf, filerOf, mineCount, nextWeekOf, personOf, progressOf, sectionOf, shortName, sourceOf, upcomingGroups, waitingOf, type Section } from "./own-tasks";
import { NOTE_TEXT, searchKey, useTaskSearch } from "./search";
import { FilterChips, FilterSheet } from "./TaskFilterBar";
import { chipCount, matches, withChip, type Filters } from "./task-filters";
import { hintOf as keysHint, useTaskKeys, type TaskAction } from "./task-keys";
import type { TasksState } from "./tasks-state";
import { Button, Dialog, DigestRow, Kbd, Monogram, RowDrawer, buttonClass } from "./ui";
import type { DigestItem } from "./ui/DigestList";
import { Icon, type IconName } from "./ui/icons";
import { addDays, ago, agoLabel, clockTime, dayDate, todayIn, when, useMobile } from "./util";
import { isTyping, overlayOpen, useGlobalKey } from "./ui/keys";
import "./tasks.css";
import { toast } from "./toast";

export type TasksTab = "mine" | "delegated" | "planning" | "all";
const TAB_KEY = "aidenhq.tasks.tab";
const readTab = (): TasksTab => {
  try {
    const v = localStorage.getItem(TAB_KEY);
    return v === "delegated" || v === "planning" || v === "all" ? v : "mine";
  } catch {
    return "mine";
  }
};
// ignore: no storage: the tab isn't kept
export const keepTab = (t: TasksTab) => { try { localStorage.setItem(TAB_KEY, t); } catch {} };

/** Tasks' tabs, on the Tasks page and over Scheduled: a tab is a link, so Scheduled's address stays its own. */
export function TasksTabs({ tab, counts }: { tab: TasksTab | "scheduled"; counts?: { mine: number; delegated: number } }) {
  const item = (id: TasksTab | "scheduled", name: string, href: string, n?: number) => (
    <a key={id} className="tt-tab" href={href} aria-current={tab === id ? "page" : undefined} onClick={() => id !== "scheduled" && keepTab(id)}>
      {name}
      {n ? <span className="tt-n">{n}</span> : null}
    </a>
  );
  return (
    <nav className="tt-tabs" aria-label="Tasks views">
      {item("mine", "Mine", "#/tasks?view=mine", counts?.mine)}
      {item("delegated", "Delegated", "#/tasks?view=delegated", counts?.delegated)}
      {item("planning", "Planning", "#/tasks?view=planning")}
      {item("all", "All", "#/tasks?view=all")}
      {item("scheduled", "Scheduled", "#/tasks/scheduled")}
    </nav>
  );
}

/** One filter set for every view (task-filters.ts, the bar in TaskFilterBar.tsx). */
const keeps = (f: Filters, hits: ReadonlySet<string> | undefined, board: Board) => (c: Card) => matches(c, f, board.assignees, Date.now(), board.timezone) && (!hits || hits.has(c.id));

/** A column's second line on All: today's date, and when Tomorrow rolls into Today. */
const hintOf = (column: string, today: string) => (column === "today" ? new Date(`${today}T12:00:00`).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" }) : column === "tomorrow" ? "Rolls into Today" : "");

/** Schedules All's Recurring list shows before "Show all N". */
const RECURRING_ROWS = 10;

/** The tasks that repeat: each schedule with its teammate, its time in words and its next run; its time changes in Scheduled. */
function RecurringList({ rows }: { rows: Board["schedules"] }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, RECURRING_ROWS);
  return (
    <section className="tk-recurring" aria-label="Recurring">
      <h2>Recurring <span className="tk-cnt">{rows.length}</span> <a className="tk-rec-link" href="#/tasks/scheduled">Change times in Scheduled</a></h2>
      {rows.length === 0 ? (
        <p className="tk-none">Nothing repeats yet. Open a task and choose Make it repeat.</p>
      ) : (
        <ul>
          {shown.map((r) => (
            <li key={r.id} className={r.paused ? "paused" : undefined}>
              {r.task ? <a href={`#/t/${r.task}`}>{r.title}</a> : <span>{r.title}</span>}
              <small>{r.agent.name} · {cap(cronText(r.cron))}{r.paused ? " · paused" : r.nextRunAt ? ` · next ${when(r.nextRunAt)}` : ""}</small>
            </li>
          ))}
        </ul>
      )}
      {rows.length > RECURRING_ROWS && <button type="button" className="tk-more" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${rows.length}`}</button>}
    </section>
  );
}

const TaskKeys = ({ columns, later, ranks }: { columns: readonly string[]; later: boolean; ranks: boolean }) => (
  <span className="tk-keys" aria-label="Keys">
    {keysHint(columns, later, ranks).map(([k, what]) => <span key={k}>{k.split(" ").map((x) => <Kbd key={x}>{x}</Kbd>)} {what}</span>)}
  </span>
);

/** Later's places: Today, Tomorrow, Next week, Someday (no date) and any day from the date form. */
function LaterItems({ timezone, onDate, onSomeday, done }: { timezone: string; onDate: (date: string) => void; onSomeday?: () => void; done: () => void }) {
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
export function MergeButton({ card, targets, onPick }: { card: Card; targets: Card[]; onPick: (into: Card) => void }) {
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

type Glyph = Section | "working" | "needs_you" | "blocked" | "queued" | "done_today" | Bucket;
const EDGE: Record<string, string> = { new: "var(--triage)", triage: "var(--triage)", today: "var(--today)", upcoming: "var(--tomorrow)", tomorrow: "var(--tomorrow)", later: "var(--later)", backlog: "var(--later)", working: "var(--working)", needs_you: "var(--warn)", blocked: "var(--urgent)", queued: "var(--later)", done_today: "var(--working)" };

/** The status glyph of a section: the same drawing in a header, on a row and in the drawer. */
function SectionGlyph({ glyph }: { glyph: Glyph }) {
  const c = EDGE[glyph];
  const g = glyph === "triage" ? "new" : glyph === "tomorrow" ? "upcoming" : glyph === "backlog" ? "later" : glyph;
  return (
    <svg className="tk-glyph" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      {g === "new" && <><circle cx="8" cy="8" r="6.2" stroke={c} strokeWidth="1.6" strokeDasharray="2.2 2.2" /><circle cx="8" cy="8" r="2" fill={c} /></>}
      {g === "today" && <><circle cx="8" cy="8" r="6.2" stroke={c} strokeWidth="1.6" /><path d="M8 4a4 4 0 0 1 0 8z" fill={c} /></>}
      {g === "upcoming" && <><circle cx="8" cy="8" r="6.2" stroke={c} strokeWidth="1.6" /><path d="M8 4v4l2.4 1.4" stroke={c} strokeWidth="1.5" strokeLinecap="round" /></>}
      {g === "later" && <circle cx="8" cy="8" r="6.2" stroke={c} strokeWidth="1.6" strokeDasharray="1 3" strokeLinecap="round" />}
      {g === "working" && <><circle cx="8" cy="8" r="6.2" stroke={c} strokeOpacity=".3" strokeWidth="1.6" /><path d="M8 1.8a6.2 6.2 0 0 1 6.2 6.2" stroke={c} strokeWidth="1.8" strokeLinecap="round" /></>}
      {g === "needs_you" && <><circle cx="8" cy="8" r="6.2" stroke={c} strokeWidth="1.6" /><path d="M8 4.6v3.8M8 10.6v.4" stroke={c} strokeWidth="1.7" strokeLinecap="round" /></>}
      {g === "blocked" && <><circle cx="8" cy="8" r="6.2" stroke={c} strokeWidth="1.6" /><path d="M3.8 12.2 12.2 3.8" stroke={c} strokeWidth="1.7" strokeLinecap="round" /></>}
      {g === "queued" && <circle cx="8" cy="8" r="6.2" stroke={c} strokeWidth="1.6" strokeDasharray="2.2 2.2" />}
      {g === "done_today" && <><circle cx="8" cy="8" r="6.8" fill={c} /><path d="m5 8.3 2.2 2.2L11 6.2" stroke="var(--accent-text)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></>}
    </svg>
  );
}

const KIND_ICON: Record<string, IconName> = { chat: "chat", mail: "mail", calendar: "calendar", pr: "reviews", doc: "brief" };

/** Cards a board column shows before "Show all N". */
const BOARD_ROWS = 12;

/** A section of a view: its rows (in date groups for Upcoming), and how many show before "Show all". */
type Block = { id: string; name: string; glyph: Glyph; groups: { label?: string; cards: Card[] }[]; limit?: number };

/**
 * A quick-add that failed restores its title only when the draft is still empty: `getDraft` reads the page's draft now (a column
 * that unmounted and came back has a stale copy), checked and restored in one updater so a title typed meanwhile is never lost.
 */
async function restoreFailedAdd(onAdd: (title: string) => Promise<boolean>, title: string, getDraft: () => string, setDraft: (f: (cur: string) => string) => void) {
  const ok = await onAdd(title);
  if (!ok) setDraft((cur) => (cur || getDraft() ? cur : title));
  return ok;
}

function QuickAdd({ bucket, draft, setDraft, onAdd }: { bucket: Bucket; draft: string; setDraft: (f: (cur: string) => string) => void; onAdd: (title: string) => Promise<boolean> }) {
  const latest = useRef(draft);
  latest.current = draft;
  return (
    <form className="aw-add" onSubmit={(e) => {
      e.preventDefault();
      const title = draft.trim();
      if (!title) return;
      setDraft(() => "");
      void restoreFailedAdd(onAdd, title, () => latest.current, setDraft);
    }}>
      <input value={draft} placeholder={`Add to ${BUCKET_NAMES[bucket]}`} aria-label={`Add a task to ${BUCKET_NAMES[bucket]}`} onChange={(e) => { const v = e.target.value; setDraft(() => v); }} />
    </form>
  );
}

interface TasksPageProps {
  t: TasksState;
  /** The view a link named (#/tasks?view=…); the address then drops it. */
  view?: TasksTab;
  /** Home's "View all" of You're waiting on: Mine, on the waiting-on tasks. */
  show?: "waiting";
  /** The palette's New task: opens the dialog, then `onCreate` clears it. */
  create?: boolean;
  onCreate?: () => void;
}

export function TasksPage({ t, view, show, create, onCreate }: TasksPageProps) {
  const mobile = useMobile();
  const board = t.board!;
  const [tab, setTabState] = useState<TasksTab>(() => view ?? readTab());
  const setTab = (v: TasksTab) => (keepTab(v), setTabState(v));
  useLayoutEffect(() => {
    if (!view && !show) return;
    if (view) setTab(view);
    if (show === "waiting") (setTab("mine"), setFilters({ label: ["waiting-on"] }));
    location.replace("#/tasks");
  }, [view, show]);
  const [chips, setFilters] = useState<Filters>({});
  // The state chip means something only where a card has a state (Delegated): leaving it, the chip stops filtering.
  const filters = tab === "delegated" ? chips : withChip(chips, "state", []);
  // An edit off Delegated carries the hidden state chip through, so coming back finds it.
  const onFilters = (f: Filters) => setFilters(tab === "delegated" ? f : withChip(f, "state", chips.state ?? []));
  const [query, setQuery] = useState("");
  // The chips the server can apply (a search hit carries no project, label or agent) go with the query, so older matches are filtered before the page is cut.
  const searchFilter = useMemo(() => ({ ...(filters.project?.length ? { project: filters.project } : {}), ...(filters.label?.length ? { label: filters.label } : {}), ...(filters.agent?.length ? { agent: filters.agent } : {}) }), [filters]);
  const found = useTaskSearch(query, searchFilter);
  const [mineMode, setMineMode] = useLayoutMode("aidenhq.tasks.mine", "list");
  const [delegatedMode, setDelegatedMode] = useLayoutMode("aidenhq.tasks.delegated", "board");
  const mode = tab === "mine" ? mineMode : tab === "delegated" ? delegatedMode : "board";
  const [at, setAt] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [assigning, setAssigning] = useState<{ card: Card; anchor: HTMLElement } | null>(null);
  const onAssign: AssignOpen = (card, anchor) => setAssigning((cur) => (cur?.anchor === anchor ? null : { card, anchor }));
  const [later, setLater] = useState<{ card: Card; anchor: HTMLElement; noSomeday?: boolean } | null>(null);
  // The open dialog's number (0: closed): a finished request closes only the dialog that sent it, never a newer draft.
  const [creating, setCreating] = useState(0);
  const dialogs = useRef(0);
  useLayoutEffect(() => void (create && (setCreating(++dialogs.current), onCreate?.())), [create]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const flip = (id: string) => setExpanded((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [phoneCol, setPhoneCol] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [showRecurring, setShowRecurring] = useState(false);
  // A column's quick-add draft lives here, not in the column: a column that unmounts (a phone's tab) keeps it.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsNow = useRef(drafts);
  draftsNow.current = drafts;
  const setDraft = (b: Bucket) => (f: (cur: string) => string) => setDrafts((d) => { const v = f(d[b] ?? ""); draftsNow.current = { ...draftsNow.current, [b]: v }; return { ...d, [b]: v }; });
  const searchRef = useRef<HTMLInputElement>(null);

  const narrowed = !!query.trim() || chipCount(filters) > 0;
  // Hits asked under other chips are stale while the next answer is on its way: they filter nothing.
  const asked = found.key === searchKey(searchFilter);
  const keep = keeps(filters, query.trim() && asked ? found.hits : undefined, board);
  const mine = useMemo(() => Object.fromEntries(BUCKETS.map((b) => [b, board.buckets[b].filter(keep)])) as Board["buckets"], [board, filters, found.hits, query, asked]);
  const lanes = useMemo(() => delegatedOf(board.work.filter(keep)), [board, filters, found.hits, query, asked]);
  const done = board.done.filter(keep);
  // Matches no section shows (closed a while ago, or done and its column off): listed by title, each opening its task page.
  // Older matches are filtered by the server; a state, priority or updated chip has no meaning for a task off the board, so it hides them.
  // All's Done lane is hidden while Done is off, so its tasks are not held there: search lists them under Older matches instead.
  const allWork = tab === "all" && !showDone ? board.work.filter((c) => c.lane !== "done_today") : board.work;
  const held = new Set([...BUCKETS.flatMap((b) => board.buckets[b]), ...allWork, ...((tab === "planning" || tab === "all") && showDone ? board.done : [])].map((c) => c.id));
  const olderOn = !!query.trim() && asked && !filters.state?.length && !filters.priority?.length && !filters.updated;
  const elsewhere = olderOn ? found.rows.filter((r) => !held.has(r.id)) : [];
  // What the filter counts are taken over: the cards of the tab on screen. All is the union of the owner's plan and the agents' work,
  // counting their done today only while its column is on.
  const filterable: Card[] = tab === "delegated" ? board.work : tab === "all" ? [...BUCKETS.flatMap((b) => board.buckets[b]), ...allWork, ...(showDone ? board.done : [])] : BUCKETS.flatMap((b) => board.buckets[b]);
  const counts = { mine: mineCount(board.buckets), delegated: delegatedCount(delegatedOf(board.work)) };
  const today = todayIn(board.timezone);
  const mergeTargets = BUCKETS.flatMap((b) => board.buckets[b]);

  const blocks: Block[] =
    tab === "mine"
      ? SECTIONS.map((s) => ({ id: s.id, name: s.name, glyph: s.id, groups: s.id === "upcoming" ? upcomingGroups(mine, today) : [{ cards: cardsOf(mine, s.id) }], ...(s.id === "new" ? { limit: NEW_ROWS } : {}) }))
      : tab === "delegated"
        ? DELEGATED.map((l) => ({ id: l.id, name: l.name, glyph: l.id, groups: [{ cards: lanes[l.id] }], limit: 10 }))
        : [
            ...(tab === "all" ? [{ id: "attention", name: "Needs attention", glyph: "needs_you" as Glyph, groups: [{ cards: [...lanes.needs_you, ...lanes.blocked] }], limit: 12 }] : []),
            ...BUCKETS.map((b) => ({
              id: b,
              name: BUCKET_NAMES[b],
              glyph: b as Glyph,
              groups: [{ cards: tab === "all" && b === "today" ? [...mine.today, ...lanes.working, ...lanes.queued] : mine[b] }],
              limit: 12,
            })),
            ...(showDone ? [{ id: "done", name: "Done", glyph: "done_today" as Glyph, groups: [{ cards: tab === "all" ? [...done, ...lanes.done_today] : done }], limit: 12 }] : []),
          ];
  const cardsIn = (b: Block) => b.groups.flatMap((g) => g.cards);
  // The rows a section shows before "Show all": a list's own limit, every board column BOARD_ROWS. J/K walk exactly these.
  const limitOf = (b: Block) => (mode === "board" ? BOARD_ROWS : b.limit);
  const shown = (b: Block) => (limitOf(b) && !narrowed && !expanded.has(b.id) ? cardsIn(b).slice(0, limitOf(b)) : cardsIn(b));
  // A phone's board shows one column: the keys walk only the column in view, so they never act on a card that can't be seen.
  const phoneBoard = mobile && mode === "board";
  const onCol = blocks.some((b) => b.id === phoneCol) ? phoneCol : blocks[0]!.id;
  const rows = blocks.filter((b) => (mode === "board" ? !phoneBoard || b.id === onCol : !collapsed.has(b.id))).flatMap(shown);
  const cardOf = (id: string | null) => (id ? rows.find((c) => c.id === id) ?? null : null);
  const columns = tab === "mine" ? SECTIONS.map((s) => s.name) : tab === "planning" ? BUCKETS.map((b) => BUCKET_NAMES[b]) : tab === "all" ? ["Needs attention", ...BUCKETS.map((b) => BUCKET_NAMES[b]), ...(showDone ? ["Done"] : [])] : [];
  const owned = (c: Card) => c.assignee === "me";
  const isWorkCard = (c: Card): c is WorkCard => "lane" in c;

  const act = (action: Exclude<TaskAction, "down" | "up" | "left" | "right">, id: string, anchor: HTMLElement | null) => {
    if (action === "showDone") return void ((tab === "planning" || tab === "all") && setShowDone((x) => !x));
    const c = cardOf(id);
    if (!c) return;
    if (action === "open") return (setAt(id), setOpen(id));
    if (action === "page") return void (location.hash = `#/t/${c.identifier}`);
    if (!assignable(c)) return;
    if (action === "rankUp" || action === "rankDown") return nudge(c, action === "rankUp" ? -1 : 1);
    if (action === "merge" && owned(c)) {
      // The merge picker lives in the task's drawer: open it there.
      setAt(id);
      setOpen(id);
      return void requestAnimationFrame(() => requestAnimationFrame(() => [...document.querySelectorAll<HTMLButtonElement>(".tasks-drawer button[aria-haspopup=menu]")].find((b) => b.textContent?.startsWith("Merge"))?.click()));
    }
    if (action === "done") return void t.actions.done(c);
    if (action === "dismiss") return void t.actions.dismiss(c);
    const chip = open ? document.querySelector<HTMLElement>(".tasks-drawer .ap-trigger, .tasks-drawer .tk-acts") : anchor?.querySelector<HTMLElement>(".ap-trigger, .ap-assign, .ap-plus");
    if (action === "assign") return onAssign(c, chip ?? anchor ?? document.body);
    if (action === "later" && owned(c)) setLater({ card: c, anchor: anchor ?? document.body });
  };
  const toColumn = (id: string, col: string) => {
    const c = cardOf(id);
    if (!c || !owned(c)) return;
    const into = tab === "mine" ? SECTIONS.find((s) => s.name === col)?.into : BUCKETS.find((b) => BUCKET_NAMES[b] === col);
    if (!into) return;
    const moved = tab === "planning" || tab === "all" ? !board.buckets[into].some((x) => x.id === id) : SECTIONS.find((s) => s.name === col)?.id !== sectionOf(board.buckets, id);
    if (moved) void t.actions.move(c, into);
  };
  /** The row in the next column over, at about the same height: the first column that has any. Left and right never wrap. */
  const hop = (id: string, dir: -1 | 1): string | null => {
    const cols = blocks.filter((b) => (mode === "board" ? !phoneBoard || b.id === onCol : !collapsed.has(b.id))).map(shown);
    const from = cols.findIndex((c) => c.some((x) => x.id === id));
    if (from < 0) return null;
    const row = cols[from]!.findIndex((x) => x.id === id);
    for (let i = from + dir; i >= 0 && i < cols.length; i += dir) if (cols[i]!.length) return cols[i]![Math.min(row, cols[i]!.length - 1)]!.id;
    return null;
  };
  const setAtKey = (id: string) => {
    setAt(id);
    if (open) setOpen(id);
    if (phoneBoard) setPhoneCol(blocks.find((b) => cardsIn(b).some((c) => c.id === id))?.id ?? onCol);
  };
  useTaskKeys({ rows: rows.map((c) => c.id), at, setAt: setAtKey, act, columns, toColumn, hop: mode === "board" ? hop : undefined, drawer: !!open }, !creating);
  // The page's own keys: / searches, C or N starts a new task, R shows the recurring tasks on All.
  useGlobalKey((e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || overlayOpen()) return;
    if (e.key === "/") (e.preventDefault(), searchRef.current?.focus());
    else if (e.key === "c" || e.key === "n") (e.preventDefault(), setCreating(++dialogs.current));
    else if (e.key === "r" && tab === "planning") (e.preventDefault(), setShowRecurring((x) => !x));
  });
  const openCard = cardOf(open);
  // A row that leaves (done, moved, filtered out) closes its drawer.
  useLayoutEffect(() => void (open && !openCard && setOpen(null)), [open, openCard]);

  const rowOf = (c: Card, block: Block): DigestItem => {
    const w = tab === "delegated" ? (c as WorkCard) : undefined;
    const wait = w ? undefined : waitingOf(c);
    const src = sourceOf(c);
    const filer = filerOf(board.assignees, c.filedBy);
    const holder = personOf(board.assignees, c.assignee, c.assigneeName);
    const project = board.projects.find((x) => x.id === c.projectId)?.name;
    return {
      id: c.id,
      cols: true,
      active: at === c.id || open === c.id,
      face: (
        <>
          <span className="tk-g"><SectionGlyph glyph={block.glyph} /></span>
          <span className="tk-kind">{!w && <Icon name={KIND_ICON[src.kind]!} size={14} />}</span>
        </>
      ),
      text: c.title,
      title: `${c.identifier} · ${c.title}`,
      onOpen: () => (setAt(c.id), setOpen(c.id)),
      meta: (
        <>
          <span className={`tk-ctx${wait || w?.lane === "needs_you" ? " warn" : w?.failed ? " bad" : ""}`}>{w ? progressOf(w) : (wait ?? src.name ?? "")}</span>
          <span className="tk-chip">{project && <span className="tk-proj"><i aria-hidden />{project}</span>}</span>
          <span className="tk-by">
            {!w ? (
              <>
                {filer && <span className="tk-from">from {shortName(filer)}</span>}
                <button type="button" className="ap-plus" aria-haspopup="dialog" aria-label={`Assign ${c.title}`} onClick={(e) => (e.stopPropagation(), onAssign(c, e.currentTarget))}><Icon name="plus" size={14} /></button>
              </>
            ) : holder && assignable(c) ? (
              <AssignTrigger who={holder} open={assigning?.card.id === c.id} label={`Reassign ${c.title}, now ${shortName(holder)}`} onOpen={(a) => onAssign(c, a)} />
            ) : (
              holder && <><Monogram name={holder.name} size={18} /><span className="tk-byn">{shortName(holder)}</span></>
            )}
          </span>
          <span className="tk-when">{w ? agoLabel(w.closedAt ?? w.activityAt) : block.id === "new" ? ago(c.createdAt) : c.carried ? `Carried ${c.carried}d` : block.id === "later" ? "Someday" : ago(c.activityAt)}</span>
        </>
      ),
      actions: !assignable(c) ? undefined : w ? (
        <>
          {w.failed && <Button size="sm" onClick={() => void t.actions.retry(c)}>Try again</Button>}
          <Button size="sm" onClick={() => void t.actions.dismiss(c)}>Dismiss</Button>
        </>
      ) : (
        <>
          <Button size="sm" onClick={() => void t.actions.done(c)}><Icon name="check" size={14} /> Done</Button>
          <LaterButton card={c} t={t} board={board} size="sm" />
          <Button size="sm" onClick={() => void t.actions.dismiss(c)}>Dismiss</Button>
        </>
      ),
    };
  };

  const list = (
    <div className="tk-card">
      {blocks.map((b) => {
        const all = cardsIn(b);
        const cut = b.limit && !narrowed && !expanded.has(b.id) ? b.limit : Infinity;
        let left = cut;
        return (
          <section key={b.id} className="tk-grp" style={{ "--e": EDGE[b.glyph] } as React.CSSProperties}>
            <header className="tk-sh" onClick={() => setCollapsed((s) => { const n = new Set(s); if (!n.delete(b.id)) n.add(b.id); return n; })}>
              <button type="button" className="tk-tog" aria-expanded={!collapsed.has(b.id)} aria-label={`${collapsed.has(b.id) ? "Expand" : "Collapse"} ${b.name}`}><Icon name="chevron" size={14} /></button>
              <SectionGlyph glyph={b.glyph} />
              <b>{b.name}</b>
              <span className="tk-cnt">{all.length}</span>
              {b.id === "new" && <span className="tk-note">filed by agents and Intake</span>}
            </header>
            {!collapsed.has(b.id) && (
              <>
                {!all.length && <p className="tk-none">{narrowed ? "No matches." : "Nothing here."}</p>}
                {b.groups.map((g, gi) => {
                  const cards = g.cards.slice(0, Math.max(0, left));
                  left -= cards.length;
                  return cards.length ? (
                    <div key={g.label ?? gi} className="ui-digest" role="list" aria-label={g.label ?? b.name}>
                      {g.label && <div className="tk-date">{g.label}</div>}
                      {cards.map((c) => <DigestRow key={c.id} d={rowOf(c, b)} />)}
                    </div>
                  ) : null;
                })}
                {all.length > cut && <button type="button" className="tk-more" onClick={() => flip(b.id)}>Show all {all.length}</button>}
                {expanded.has(b.id) && b.limit && all.length > b.limit && !narrowed && <button type="button" className="tk-more" onClick={() => flip(b.id)}>Show fewer</button>}
              </>
            )}
          </section>
        );
      })}
    </div>
  );

  // The bucket a column's cards keep an order in, when they have one: All's buckets, and Mine's New, Today and Later (Upcoming
  // mixes buckets, so it has no order of its own).
  const bucketOfColumn = (col: string): Bucket | undefined => (tab === "planning" || tab === "all" ? BUCKETS.find((b) => b === col) : tab === "mine" && col !== "upcoming" ? SECTIONS.find((s) => s.id === col)?.into : undefined);
  /** Every task the column ranks, as the board holds them (a filter hides some, which keep their places). */
  const rankedIn = (col: string): Card[] => (tab === "mine" ? cardsOf(board.buckets, col as Section) : board.buckets[col as Bucket]);
  /** The ranked list with `id` taken out and put before `before` (last when null or not in the list, after the last card on screen). */
  const placed = (col: string, id: string, before: string | null): string[] => {
    const rest = rankedIn(col).map((x) => x.id).filter((x) => x !== id);
    const seen = blocks.find((b) => b.id === col);
    const visible = seen ? shown(seen).map((x) => x.id).filter((x) => x !== id) : [];
    // A drop above an agent's card (or at the end when one is last) lands after the owner card shown before it. Owner cards hidden by a
    // filter keep their place, so the task never jumps past them.
    let i = before ? rest.indexOf(before) : -1;
    if (i < 0) {
      const upto = before ? visible.indexOf(before) : visible.length;
      i = rest.length;
      for (let j = (upto < 0 ? visible.length : upto) - 1; j >= 0; j--) {
        const k = rest.indexOf(visible[j]!);
        if (k >= 0) { i = k + 1; break; }
      }
    }
    rest.splice(i < 0 ? rest.length : i, 0, id);
    return rest;
  };
  /** Ranks `c` one place up or down among the cards on screen in its column. */
  const nudge = (c: Card, by: -1 | 1) => {
    const b = blocks.find((x) => cardsIn(x).some((k) => k.id === c.id));
    const into = b && bucketOfColumn(b.id);
    if (!b || !into || !owned(c)) return;
    // Only the owner's cards rank: the agents' cards in Today are not peers to move past.
    const on = shown(b).filter(owned);
    const peer = on[on.findIndex((k) => k.id === c.id) + by];
    if (peer) void t.actions.place(c, into, placed(b.id, c.id, by < 0 ? peer.id : on[on.indexOf(peer) + 1]?.id ?? null));
  };
  // A card dropped on a column plans it there, between the cards where it lands; Mine's Upcoming asks for the day.
  const drop = (id: string, to: string, header: HTMLElement, before: string | null | undefined) => {
    const c = BUCKETS.flatMap((b) => board.buckets[b]).find((x) => x.id === id);
    if (!c) return;
    const into = bucketOfColumn(to);
    // Dropped on its own place: nothing moves.
    if (before === id) return;
    // Among other cards the drop ranks; into an empty column, or a column with no order, it is only a move.
    const ranked = into !== undefined && before !== undefined && rankedIn(to).some((x) => x.id !== id);
    // The cards it leaves, in their order (its place among them is what Undo restores), and whether its day must go: a dated card dropped into Mine's Later.
    const left = BUCKETS.flatMap((b) => (board.buckets[b].some((x) => x.id === id) ? [board.buckets[b].map((x) => x.id)] : []))[0];
    const reset = tab === "mine" && to === "later" && c.scheduled !== undefined;
    const here = tab === "mine" ? to === sectionOf(board.buckets, id) : !!into && board.buckets[into].some((x) => x.id === id);
    if (here) return ranked && into ? void t.actions.place(c, into, placed(to, id, before), { reset }) : undefined;
    if (tab === "mine" && to === "upcoming") return setLater({ card: c, anchor: header, noSomeday: true });
    if (!into) return;
    void (ranked || reset ? t.actions.place(c, into, placed(to, id, before ?? null), { reset, ...(left ? { source: left } : {}) }) : t.actions.move(c, into));
  };
  const carried = board.buckets.today.filter((c) => c.carried);
  const boardView = (
    <BoardColumns
      columns={blocks.map((b) => ({
        id: b.id,
        name: b.name,
        cards: cardsIn(b),
        ...(hintOf(b.id, today) ? { hint: hintOf(b.id, today) } : {}),
        ...((tab === "planning" || tab === "all") && BUCKETS.includes(b.id as Bucket) ? { add: <QuickAdd bucket={b.id as Bucket} draft={drafts[b.id] ?? ""} setDraft={setDraft(b.id as Bucket)} onAdd={(title) => t.actions.add(title, b.id as Bucket)} /> } : {}),
        ...((tab === "planning" || tab === "all") && b.id === "today" && carried.length && !narrowed ? { note: <div className="aw-carry"><span>{carried.length} carried over</span><Button size="sm" onClick={() => void t.actions.carryOn(carried)}>Move to Tomorrow</Button></div> } : {}),
      }))}
      phone={onCol}
      onPhone={setPhoneCol}
      narrowed={narrowed}
      expanded={expanded}
      onFlip={flip}
      limit={BOARD_ROWS}
      onDrop={tab === "delegated" ? undefined : drop}
      droppable={tab === "all" ? (col) => BUCKETS.includes(col as Bucket) : undefined}
      ranks={(col) => !!bucketOfColumn(col)}
      card={(c) => {
        // as: every Delegated block holds the board's work cards.
        if (tab === "delegated") return <BoardCard key={c.id} c={c as WorkCard} board={board} active={at === c.id} onOpen={() => (setAt(c.id), setOpen(c.id))} onAssign={onAssign} assigning={assigning?.card.id} onRetry={() => void t.actions.retry(c)} />;
        if (isWorkCard(c)) return <BoardCard key={c.id} c={c} board={board} active={at === c.id} onOpen={() => (setAt(c.id), setOpen(c.id))} onAssign={onAssign} assigning={assigning?.card.id} onRetry={() => void t.actions.retry(c)} queuedBadge={tab === "all"} />;
        return <MineCard key={c.id} c={c} board={board} active={at === c.id} onOpen={() => (setAt(c.id), setOpen(c.id))} onAssign={onAssign} assigning={assigning?.card.id} onDone={() => void t.actions.done(c)} />;
      }}
    />
  );

  const search = (
    <div className={`search${found.busy ? " busy" : ""}`}>
      <input ref={searchRef} type="search" placeholder="Search tasks" aria-label="Search tasks" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (setQuery(""), e.currentTarget.blur())} />
      {found.busy ? <span className="search-busy" role="status" aria-label="Searching" /> : !mobile && <kbd>/</kbd>}
    </div>
  );
  const empty = tab === "delegated" && !board.work.length && !narrowed;
  return (
    <>
      <header className={`page-tools tt-tools${mobile ? " phone" : ""}`}>
        <div className="tt-row">
          {!mobile && <h1>Tasks</h1>}
          <TasksTabs tab={tab} counts={counts} />
          <span className="spacer" />
          {tab === "delegated" && <span className={`tt-asof${t.stale ? " stale" : ""}`} title="Every lane is one snapshot of the board">As of {clockTime(board.asOf)}</span>}
          {(tab === "mine" || tab === "delegated") && <LayoutSwitch mode={mode} onChange={tab === "mine" ? setMineMode : setDelegatedMode} />}
          {tab === "planning" && <button type="button" className={`btn${showRecurring ? " on" : ""}`} aria-pressed={showRecurring} title="The tasks that repeat (r)" onClick={() => setShowRecurring(!showRecurring)}>Recurring</button>}
          {(tab === "planning" || tab === "all") && <button type="button" className={`btn${showDone ? " on" : ""}`} aria-pressed={showDone} title="Done (d)" onClick={() => setShowDone(!showDone)}>Done</button>}
          {!mobile && search}
          <button type="button" className="btn primary" onClick={() => setCreating(++dialogs.current)} title="New task (c)" aria-label="New task">
            <Icon name="plus" size={14} /> {!mobile && <span className="tt-newlabel">New task</span>}
          </button>
        </div>
        <div className="tt-row">
          {mobile && search}
          {mobile ? <FilterSheet filters={filters} onChange={onFilters} board={board} cards={filterable} states={tab === "delegated"} /> : <FilterChips filters={filters} onChange={onFilters} board={board} cards={filterable} states={tab === "delegated"} />}
          <span className="spacer" />
          {!mobile && <TaskKeys columns={columns} later={tab !== "delegated"} ranks={tab !== "delegated"} />}
        </div>
        {found.note && <p className="search-note">{NOTE_TEXT[found.note]}</p>}
      </header>
      <main className={`tk${mode === "board" ? " tk-board" : ""}`} aria-label={tab === "mine" ? "Mine" : tab === "delegated" ? "Delegated" : tab === "planning" ? "Planning" : "All"}>
        {board.incomplete && <p className="tk-incomplete" role="status">Showing the newest tasks only: the board holds more than it lists. Search finds the rest.</p>}
        {empty ? <div className="tk-empty"><b>Nothing is delegated yet.</b><span>Ask Aiden to take a task and it shows up here.</span></div> : mode === "board" ? boardView : list}
        {tab === "planning" && showRecurring && <RecurringList rows={board.schedules} />}
        {(elsewhere.length > 0 || (olderOn && found.more)) && (
          <section className="tk-elsewhere" aria-label="Older matches">
            <h2>Older matches</h2>
            <ul>{elsewhere.map((r) => <li key={r.id}><a href={`#/t/${r.identifier}`} title={r.identifier}>{r.title}</a> <small>{r.status === "done" ? "Done" : r.status === "cancelled" ? "Dismissed" : "Open"}</small></li>)}</ul>
            {found.more && <button type="button" className="tk-more" onClick={found.more}>Show more</button>}
          </section>
        )}
      </main>
      {openCard && (
        <TaskDrawer
          key={openCard.id}
          card={openCard}
          board={board}
          t={t}
          section={blocks.find((b) => cardsIn(b).some((c) => c.id === openCard.id))}
          mergeTargets={mergeTargets}
          onClose={() => setOpen(null)}
          onAssign={onAssign}
          assigning={assigning?.card.id}
         
        />
      )}
      {later && (
        <Popover anchor={later.anchor} onClose={() => setLater(null)}>
          <LaterItems timezone={board.timezone} onDate={(d) => void t.actions.later(later.card, d)} onSomeday={later.noSomeday ? undefined : () => void t.actions.someday(later.card)} done={() => setLater(null)} />
        </Popover>
      )}
      {assigning && <AssignPicker key={assigning.card.id} card={assigning.card} anchor={assigning.anchor} board={board} onAssign={(to, note) => void t.actions.assign(assigning.card, to, note)} onClose={() => setAssigning(null)} />}
      {creating > 0 && <NewTask key={creating} board={board} onClose={() => setCreating(0)} onCreated={(title, agent) => (setCreating((cur) => (cur === creating ? 0 : cur)), toast(agent ? `Added · ${agent} is on it` : `Added ${title} to New`), void t.reload())} />}
    </>
  );
}

/** The slide-over a row opens: the task's actions and facts, its description, sub-tasks and activity, and a comment box. */
function TaskDrawer({ card, board, t, section, mergeTargets, onClose, onAssign, assigning }: {
  card: Card;
  board: Board;
  t: TasksState;
  section?: Block;
  mergeTargets: Card[];
  onClose: () => void;
  onAssign: AssignOpen;
  assigning?: string;
}) {
  const [issue, setIssue] = useState<IssueView | null>(null);
  const [error, setError] = useState("");
  const load = () => tasksApi.task(card.id).then((v) => (setIssue(v), setError("")), (e: Error) => setError(e.message));
  const w = "lane" in card ? (card as WorkCard) : undefined;
  // Work starting moves the card's lane, not its activity: the details (and so the run Stop names) reload then too.
  useLayoutEffect(() => void load(), [card.id, card.activityAt, w?.lane]);
  // Stop names the run this card shows working, once its details are loaded: never whichever run is current by then.
  const runningId = issue?.attempts.find((a) => a.state === "running")?.id;
  const mine = card.assignee === "me";
  const owner = personOf(board.assignees, card.assignee, card.assigneeName);
  const filer = filerOf(board.assignees, card.filedBy);
  const project = board.projects.find((x) => x.id === card.projectId)?.name;
  const prefix = prefixOf(board);
  const facts: [string, React.ReactNode][] = [
    ["Assignee", owner && assignable(card) ? <AssignTrigger who={owner} open={assigning === card.id} label={`${owner.kind === "me" ? "Assign" : "Reassign"} ${card.title}, now ${shortName(owner)}`} onOpen={(a) => onAssign(card, a)} /> : owner && shortName(owner)],
    ["Project", project],
    ["Filed by", filer && shortName(filer)],
    ["When", card.scheduled ? dayDate(card.scheduled.date) : when(card.createdAt)],
    ["Repeats", card.recurring && (card.recurring.paused ? "Paused" : card.recurring.nextRunAt ? `Next ${when(card.recurring.nextRunAt)}` : "Yes")],
    ["Task", <span title="The task's reference">{card.identifier}</span>],
  ];
  const head = (
    <>
      {section && <SectionGlyph glyph={section.glyph} />}
      <span className="tk-path">{section?.name ?? "Task"}</span>
      <span className="tk-kb"><Kbd>J</Kbd><Kbd>K</Kbd></span>
    </>
  );
  return (
    <RowDrawer rowId={card.id} onClose={onClose} className="tasks-drawer" head={head} foot={<><span className="tk-upd">Updated {when(card.activityAt)}</span><a className="home-drawer-open" href={`#/t/${card.identifier}`}>Open task <span aria-hidden>→</span></a></>}>
      <div className="tk-d">
        <h2 className="tk-title">{card.title}</h2>
        {(w ? progressOf(w) : waitingOf(card)) && <p className={`tk-dwait${w && w.lane !== "needs_you" ? " calm" : ""}`}>{w ? progressOf(w) : waitingOf(card)}</p>}
        {assignable(card) && (
          <div className="tk-acts">
            <Button variant="primary" onClick={() => (onClose(), void t.actions.done(card))}><Icon name="check" size={14} /> Done</Button>
            {mine && <LaterButton card={card} t={t} board={board} />}
            {mine && <MergeButton card={card} targets={mergeTargets} onPick={(into) => (onClose(), void t.actions.merge(card, into))} />}
            {w?.failed && <Button onClick={() => void t.actions.retry(card)}>Try again</Button>}
            {w?.lane === "working" && <Button variant="danger" disabled={!runningId} onClick={() => runningId && void t.actions.stop(card, runningId)}>Stop</Button>}
            <span className="tk-grow" />
            <Button onClick={() => (onClose(), void t.actions.dismiss(card))}>Dismiss</Button>
          </div>
        )}
        <dl className="tk-fields">{facts.filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}{issue?.lines.map((l) => <div key={l.id} className="tk-line-row"><dt>{l.label}</dt><dd className={l.tone ? `tk-line ${l.tone}` : undefined}>{l.text}</dd></div>)}</dl>
        {error && <p className="alert">{error}</p>}
        {!issue && !error && <p className="tk-none">Loading…</p>}
        {issue && <TaskBody issue={issue} prefix={prefix} onChanged={() => void load().then(t.reload)} />}
      </div>
    </RowDrawer>
  );
}

/** A task's description, sub-tasks and activity with the comment box: the drawer's and the task page's. */
export function TaskBody({ issue, prefix, onChanged }: { issue: IssueView; prefix: string; onChanged: () => void }) {
  const about = !!issue.description || issue.children.length > 0 || !!issue.parentRef;
  return (
    <div className={about ? "tk-cols" : undefined}>
      {about && <div>
        {issue.description && (
          <section className="tk-area">
            <h3>About</h3>
            <Markdown className="tk-md" text={issue.description} prefix={prefix} />
          </section>
        )}
        {issue.children.length > 0 && (
          <section className="tk-area">
            <h3>Sub-tasks</h3>
            <ul className="tk-subs">
              {issue.children.map((s) => (
                <li key={s.id} className={s.status === "done" ? "done" : ""}>
                  <i className="tk-ck" aria-hidden>{s.status === "done" && <Icon name="check" size={10} />}</i>
                  <a href={`#/t/${s.identifier}`} title={s.identifier}>{s.title}</a>
                </li>
              ))}
            </ul>
          </section>
        )}
        {issue.parentRef && (
          <section className="tk-area">
            <h3>Part of</h3>
            <div className="tk-link"><b>{issue.parentRef.title}</b><a className="btn" href={`#/t/${issue.parentRef.identifier}`}>Open</a></div>
          </section>
        )}
      </div>}
      <Activity issue={issue} prefix={prefix} onChanged={onChanged} />
    </div>
  );
}

/** The thread, oldest first, and the box that writes on it. Words that did not come from the owner are fenced as data. */
// Unsent comments by task: opening a sub-task or a run unmounts the box, coming back finds the words again.
// A store, not state: the slide-over and the task page can be open at once on the same task, and each shows the other's words.
const commentDrafts = new Map<string, string>();
const draftWatchers = new Set<() => void>();
const watchDrafts = (f: () => void) => (draftWatchers.add(f), () => void draftWatchers.delete(f));
const useCommentDraft = (id: string) => {
  const text = useSyncExternalStore(watchDrafts, () => commentDrafts.get(id) ?? "");
  return [text, (v: string) => (v ? commentDrafts.set(id, v) : commentDrafts.delete(id), draftWatchers.forEach((f) => f()))] as const;
};

/** A thread longer than FOLD_AT shows its latest FOLD_KEEP comments until the earlier ones are unfolded. */
const FOLD_AT = 8;
const FOLD_KEEP = 5;

function Activity({ issue, prefix, onChanged }: { issue: IssueView; prefix: string; onChanged: () => void }) {
  const [text, setText] = useCommentDraft(issue.id);
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const typed = useRef(0);
  // The box grows with its text, to the CSS max-height, and shrinks back when the text does.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const shorter = text.length < typed.current;
    typed.current = text.length;
    if (!text) return void (el.style.height = "");
    if (!shorter && el.scrollHeight <= el.clientHeight) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  // A long thread shows its latest comments; the earlier ones unfold on a tap and fold back.
  const [unfolded, setUnfolded] = useState(false);
  const folded = !unfolded && issue.comments.length > FOLD_AT ? issue.comments.length - FOLD_KEEP : 0;
  const shownComments = folded ? issue.comments.slice(folded) : issue.comments;
  const ask = issue.waiting?.kind === "reply" && issue.waiting.toOwner ? issue.waiting : undefined;
  const answer = (body: string) => answerTask(issue.id, body, ask!.wait).then(onChanged, (e: Error) => (e instanceof StaleAnswer && onChanged(), Promise.reject(e)));
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      const sent = text;
      await tasksApi.comment(issue.id, sent);
      // Only the words sent: the other view of this task may have written a follow-up in the shared draft meanwhile.
      if ((commentDrafts.get(issue.id) ?? "") === sent) setText("");
      onChanged();
    } catch (e) {
      toast(`Couldn't send: ${(e as Error).message}`);
    } finally {
      setSending(false);
    }
  };
  return (
    <section className="tk-area tk-act">
      <h3>Activity</h3>
      {folded > 0 && <button type="button" className="tk-more" onClick={() => setUnfolded(true)}>Show {folded} earlier {folded === 1 ? "comment" : "comments"}</button>}
      {unfolded && issue.comments.length > FOLD_AT && <button type="button" className="tk-more" onClick={() => setUnfolded(false)}>Fold earlier comments</button>}
      <ol className="tk-events">
        {shownComments.map((c) => (
          <li key={c.id} className={c.kind === "notice" ? "notice" : undefined}>
            {c.kind === "comment" && <Monogram name={c.author.name} size={20} />}
            <div>
              <ActivityText item={c} prefix={prefix} />
              <small>{when(c.createdAt)}</small>
            </div>
          </li>
        ))}
        {!issue.comments.length && <li className="tk-none">No activity yet.</li>}
      </ol>
      {ask && <AnswerForm key={`${ask.wait}:${ask.since}`} questions={ask.questions?.length ? ask.questions : [{ question: "Your reply", options: [] }]} onAnswer={answer} />}
      <form className="tk-cmt" onSubmit={(e) => (e.preventDefault(), void send())}>
        <textarea ref={box} rows={3} readOnly={sending} value={text} placeholder="Write a comment" aria-label="Write a comment" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && (e.preventDefault(), void send())} />
        <button type="submit" className="icon-btn" aria-label="Send" disabled={sending || !text.trim()}><Icon name="send" size={16} /></button>
      </form>
    </section>
  );
}

/** One activity item's words: five lines until Show more, shown only when the words actually overflow. */
function ActivityText({ item, prefix }: { item: IssueView["comments"][number]; prefix: string }) {
  const [expanded, setExpanded] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const overflow = useClampedOverflow(ref, expanded, item.body);
  return (
    <>
      <span ref={ref} className={`tk-etext${expanded ? " open" : ""}`}>
        {item.kind === "comment" && <b>{item.author.kind === "me" ? "You" : item.author.name} </b>}
        {item.kind === "notice" ? item.body : <span className={item.untrusted ? "fenced" : undefined}><Markdown text={item.body} prefix={prefix} className="tk-emd" /></span>}
      </span>
      {overflow && <button type="button" className="link-btn small tk-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show more"}</button>}
    </>
  );
}

/** New task: a title, who takes it (you, or an agent with instructions), one create. */
function NewTask({ board, onClose, onCreated }: { board: Board; onClose: () => void; onCreated: (title: string, agent?: string) => void }) {
  const [title, setTitle] = useState("");
  const [to, setTo] = useState("me");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const agent = to === "me" ? undefined : board.assignees.find((a) => a.key === to);
  const create = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await tasksApi.create({ title: title.trim(), assignee: to, ...(agent && text.trim() ? { body: text.trim() } : {}) });
      onCreated(title.trim(), agent?.name);
    } catch (e) {
      setError(`Couldn't add: ${(e as Error).message}`);
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="New task"
      actions={
        <>
          <span className="muted small new-where">{agent ? (text.trim() ? `${shortName(agent)} starts on it` : `${shortName(agent)} asks you for instructions`) : "Lands in New"}</span>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!title.trim() || busy} onClick={() => void create()}>{agent ? (text.trim() ? `Create and start ${shortName(agent)}` : `Create for ${shortName(agent)}`) : "Create"}</Button>
        </>
      }
    >
      <form className="new-task-form" onSubmit={(e) => (e.preventDefault(), void create())}>
        <input className="new-title" autoFocus value={title} readOnly={busy} placeholder="What needs doing?" aria-label="Title" onChange={(e) => setTitle(e.target.value)} />
        <label className="tk-sel">
          <select aria-label="Who takes it" value={to} onChange={(e) => setTo(e.target.value)}>
            {board.assignees.map((a) => <option key={a.key} value={a.key}>{a.kind === "me" ? "You" : a.name}</option>)}
          </select>
          <Icon name="chevron" size={12} />
        </label>
        {agent && <textarea value={text} placeholder={`Instructions for ${shortName(agent)}: links, what to report back. Without instructions the task waits for you to add them.`} aria-label="Instructions" onChange={(e) => setText(e.target.value)} />}
        {error && <p className="alert" role="alert">{error}</p>}
      </form>
    </Dialog>
  );
}

