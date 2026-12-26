// Home (#/): the board's front page. One list: what the agents ask, answered in place (J/K, E, S), then the owner's to-dos;
// his world (who he waits on, today's calendar); the teammates. One read (GET /api/home), and a block with no source or
// no data is left out, never shown empty. #/approvals/<id> opens that card in the detail drawer.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HttpStatusError, SignInRequired } from "./kernel";
import { homeApi, type Home, type HomePainted, type NeedRow, type Waiting } from "./kernel-home";
import { answerTask, StaleAnswer, tasksApi } from "./kernel-tasks";
import { BatchReview, type CardRow } from "./BatchReview";
import { CardAlone, RowDetail, WaitingDetail, type Acts, type Receipt } from "./HomeDrawer";
import { LaterMenu, localInstant } from "./LaterMenu";
import { doneAction, needAgents, needHref, needKey, laterRef, useNeedsKeys, type OneRow } from "./needs";
import { useHome } from "./queries";
import { channelName } from "./channel-names";
import { clearDelivered, hereId, pushSupported } from "./phone";
import { HomeChat } from "./HomeChat";
import { GetStartedCard, ModelPauseCard, setupHeadline, Tips } from "./GettingStarted";
import { Roster, TeamTiles } from "./HomeTeam";
import { AskRow, StoppedRow, TodoRow } from "./HomeRows";
import { Bone } from "./Skeleton";
import { Banner, Button, Input, LinkButton, DigestList, Page, SectionCard } from "./ui";
import { addDays, clockOpts, todayIn, untilLabel, errText, cssVars } from "./util";
import "./home.css";
import { toast } from "./toast";
import { useQuery } from "./cache";
import { QUERIES } from "./queries";
import { andList, productNames } from "./shared/library-title";

/** How long a handled row shows its receipt before it slides away (home.css `need-out`). */
const NOTIFY_KEY = "aidenhq.notify-ask";
const RECEIPT_MS = 1800;
/** What the detail drawer shows: a Needs row (by its key), a You're waiting on row (by its task's id), or a card that isn't in Needs (#/approvals/<id>). */
const askingOf = (rows: NeedRow[]) => new Set(rows.flatMap((r) => (r.group === "ask" ? needAgents(r) : [])));
type Pane = { kind: "row"; key: string } | { kind: "waiting"; id: string } | { kind: "card"; id: string } | null;

/** What Later's toast says: "Hidden until tomorrow", else "Hidden until Fri". */
const hiddenUntil = (today: string, date: string) => (date === addDays(today, 1) ? "Hidden until tomorrow" : `Hidden until ${untilLabel(today, date)}`);
const hourIn = (tz: string | undefined, d = new Date()) => Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: tz }).format(d));
const timeIn = (tz: string | undefined, d: Date) => new Intl.DateTimeFormat(undefined, { ...clockOpts(), timeZone: tz }).format(d);
/** The sizes of New and Upcoming, as Tasks counts them, and the way there. */
export type Day = { triage: number; week: number; /** Opens Tasks on Mine (the list these counts come from). */ open: () => void };

/** The full list ("Show N more"): pages of 100 read from the top, refreshed whenever Home is, until `want` rows are in. */
const TODO_ROWS = 10;
const NEEDS_PAGE = 100;
const NO_ROWS: NeedRow[] = [];
/** The read's first page already holds every ask (`asks` of them), so each step reads that many more to-dos. */
function useAllNeeds(open: boolean, asOf: string | undefined, asks: number) {
  const [rows, setRows] = useState<NeedRow[]>([]);
  const [total, setTotal] = useState(0);
  const [want, setWant] = useState(NEEDS_PAGE);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    (async () => {
      const got: NeedRow[] = [];
      let all = 0;
      do {
        const page = await homeApi.needs(got.length, NEEDS_PAGE);
        got.push(...page.rows);
        all = page.total;
        if (!page.rows.length) break;
      } while (got.length < Math.min(asks + want, all));
      if (live) (setRows(got), setTotal(all), setError(""));
    })().catch((e) => live && (setError(errText(e))));
    return () => void (live = false);
  }, [open, asOf, want, asks]);
  return { rows: open ? rows : NO_ROWS, total, error, more: open && rows.length < total, showMore: () => setWant((w) => w + NEEDS_PAGE) };
}

/** `front`: Home is the page in front, no overlay (a task, a run) over it: only then do its keys work. `day`: the sizes of the
 * owner's New and Upcoming. */
export function HomeView({ card, name, timezone, front, day }: { card?: string; name?: string; timezone: string; front: boolean; day?: Day }) {
  const q = useHome();
  const data = q.data;
  const reload = q.reload;
  const [pane, setPane] = useState<Pane>(null);
  // Home is open (or comes back to the front): what the phone showed is read, so its notifications and badge clear.
  const shownHome = !!data && !q.stale;
  useEffect(() => {
    if (!front || !shownHome) return;
    const clear = () => document.visibilityState === "visible" && void clearDelivered();
    clear();
    document.addEventListener("visibilitychange", clear);
    return () => document.removeEventListener("visibilitychange", clear);
  }, [front, shownHome]);
  const [notify, setNotify] = useState(() => {
    try {
      return pushSupported() && !hereId() && localStorage.getItem(NOTIFY_KEY) !== "no";
    } catch {
      return pushSupported() && !hereId();
    }
  });
  const dismissNotify = () => {
    setNotify(false);
    try {
      localStorage.setItem(NOTIFY_KEY, "no");
    // ignore: no storage: the choice isn't kept
    } catch {}
  };
  const [viewAll, setViewAll] = useState(false);
  const allNeeds = useAllNeeds(viewAll, data?.asOf, data?.needs.asks ?? 0);
  // The newest rows Home read, then (View all) the rest of the list below them.
  const listedNeeds = useMemo(() => {
    const top = data?.needs.rows ?? [];
    return [...top, ...allNeeds.rows.filter((r) => !top.some((n) => needKey(n) === needKey(r)))];
  }, [data?.needs.rows, allNeeds.rows]);
  const waitingOn = useWaitingOn(data?.waiting.rows ?? null, timezone, reload, pane?.kind === "waiting" ? pane.id : null, (id) => setPane({ kind: "waiting", id }));
  // The live refresh is App's (one settled read of this same query serves its badge and this page).
  // Answered and decided rows keep their receipt for this visit, even when a refetch still lists them: it is what marks the row
  // handled. The row shows the receipt briefly, then slides away (`leaving`); it is `gone` once the slide has ended.
  // `at`: the place the row held, so one a refetch leaves out keeps it while its receipt shows.
  const [receipts, setReceipts] = useState<Map<string, Receipt & { at: number }>>(() => new Map());
  const places = useRef<string[]>([]);
  // A row's first outcome stands for the visit: Later (its own request in flight) can't replace a decision that just landed,
  // and its Undo can't claim to reverse one. Clearing a receipt (Undo) is still allowed.
  const receipt = useCallback((row: NeedRow, r: Omit<Receipt, "row"> | null) => setReceipts((m) => { const k = needKey(row); if (r && m.has(k)) return m; const n = new Map(m); if (r) n.set(k, { ...r, row, at: places.current.indexOf(k) }); else n.delete(k); return n; }), []);
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef(new Map<string, number>());
  useEffect(() => {
    const t = timers.current;
    for (const [k, r] of receipts) if (!r.now && !t.has(k)) t.set(k, window.setTimeout(() => setLeaving((s) => new Set(s).add(k)), RECEIPT_MS));
    for (const [k, id] of t) if (!receipts.has(k)) (clearTimeout(id), t.delete(k), setLeaving((s) => new Set([...s].filter((x) => x !== k))), setGone((s) => new Set([...s].filter((x) => x !== k))));
  }, [receipts]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  // A receipt answers one wait: when the kernel lists the row again from a newer one (a follow-up question on the same task),
  // the receipt goes, so the new wait shows and can be answered.
  useEffect(() => {
    setReceipts((m) => {
      const newer = [...m].filter(([k, r]) => listedNeeds.some((n) => needKey(n) === k && n.since > r.row.since));
      return newer.length ? new Map([...m].filter(([k]) => !newer.some(([x]) => x === k))) : m;
    });
  }, [listedNeeds]);
  // A row with a receipt stays for the visit after a refetch leaves it out (answered, decided), with its receipt (so its open
  // drawer keeps it), in its own place.
  const rows = useMemo(() => {
    const all = [...listedNeeds];
    const kept = [...receipts.values()].filter(({ row }) => !listedNeeds.some((n) => needKey(n) === needKey(row)));
    for (const { row, at } of kept.sort((a, b) => a.at - b.at)) all.splice(at < 0 ? all.length : at, 0, row);
    return all;
  }, [listedNeeds, receipts]);
  places.current = rows.map(needKey);
  // A row closed at the click goes in the same paint the next to-do takes its place, so the list keeps its height.
  const shown = rows.filter((r) => { const done = receipts.get(needKey(r)); return !done || !(done.now || gone.has(needKey(r))); });
  const asks = shown.filter((r) => r.group === "ask");
  const allTodos = shown.filter((r): r is NeedRow & { kind: "open" } => r.group === "todo" && r.kind === "open");
  const todos = viewAll ? allTodos : allTodos.slice(0, TODO_ROWS);
  const live = [...asks, ...todos].filter((r) => !receipts.has(needKey(r)));
  const linkLabel = (r: NeedRow) => (r.link?.connection ? `Open in ${channelName(r.link.connection, r.link.url)}` : "Open source");
  // Select: tick several cards, then review and approve them together or reject them. Only cards with a pending decision can be ticked.
  const [selecting, setSelecting] = useState(false);
  // Reject n asks for one reason first (optional): every agent is told it.
  const [rejectAsk, setRejectAsk] = useState(false);
  const [reason, setReason] = useState("");
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [reviewing, setReviewing] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const cards = live.filter((r): r is CardRow => r.kind === "approval" && r.decision.decision?.state === "pending");
  const picked = cards.filter((r) => ticked.has(needKey(r)));
  // Every selected card was decided (each leaves `picked`): the review has nothing left to show, and must not reopen on the next tick.
  useEffect(() => {
    if (reviewing && !picked.length) setReviewing(false);
  }, [reviewing, picked.length]);
  const stopSelecting = () => (setSelecting(false), setTicked(new Set()), setReviewing(false), setRejectAsk(false), setReason(""));
  const tick = (k: string) => setTicked((t) => { const n = new Set(t); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  const paneReceipt = pane?.kind === "row" ? receipts.get(pane.key) : undefined;
  const paneRow = pane?.kind === "row" ? rows.find((r): r is OneRow => r.kind !== "stopped" && needKey(r) === pane.key) : undefined;
  const paneWaiting = pane?.kind === "waiting" ? waitingOn.rows.find((w) => w.id === pane.id) : undefined;

  // A Later snooze ends at 08:00 in the owner's timezone with no event: read Home again at the next 08:00.
  useEffect(() => {
    const today = todayIn(timezone);
    let at = Date.parse(localInstant(today, 8, timezone));
    if (at <= Date.now()) at = Date.parse(localInstant(addDays(today, 1), 8, timezone));
    const t = window.setTimeout(() => void reload(), Math.max(0, at - Date.now()) + 1000);
    return () => clearTimeout(t);
  }, [timezone, reload, data?.asOf]);

  const fail = (e: unknown, what: string) => {
    if (e instanceof StaleAnswer) toast(e.message);
    else if (e instanceof HttpStatusError && e.status === 409) toast("Already handled, or it changed");
    else toast(`Couldn't ${what}: ${errText(e)}`);
    void reload();
  };
  /** Runs a row's request; a failure is said once (a toast) and rethrown so a form keeps what was typed. */
  const attempt = async (what: string, f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      fail(e, what);
      throw e;
    }
  };
  /** Closes a row's task: the row leaves at the click, and comes back with the error if the close is refused. */
  const closeNow = async (row: NeedRow, task: string, as: "done" | "cancelled", text: string, what: string) => {
    const k = needKey(row);
    receipt(row, { text, now: true, saving: true });
    await attempt(what, () => tasksApi.close(task, as)).catch((e) => { receipt(row, null); throw e; });
    setReceipts((m) => { const r = m.get(k); return r ? new Map(m).set(k, { ...r, saving: false }) : m; });
    undoClose(row, task, as === "done" ? "done" : "dismissed");
  };
  // An agent's task comes back open, its question or failure gone: that is said as what it is.
  const undoClose = (row: NeedRow, task: string, how: string) => toast(`${row.title} · ${how}`, { label: row.group === "todo" ? "Undo" : "Reopen", run: () => void tasksApi.reopen(task).then(() => (receipt(row, null), reload()), (e) => fail(e, "undo")) });
  /** Refuses words for a row being closed: the drawer's form says so and keeps them. */
  const stillOpen = (row: NeedRow) => {
    if (receipts.has(needKey(row))) throw new Error("Not sent: this is being closed");
  };
  const acts: Acts = {
    answer: async (row, text) => {
      stillOpen(row);
      await attempt("answer", () => answerTask(row.task.id, text, row.wait)).then(() => receipt(row, { text: `Sent: ${text}` }));
    },
    tapped: async (row, option) => {
      stillOpen(row);
      await attempt("answer", () => homeApi.answer(row.id, option)).then(() => receipt(row, { text: `Answered: ${row.question.options[option] ?? ""}` }));
    },
    decided: (row, as) => receipt(row, { text: as === "approve" ? "Approved" : "Rejected" }),
    later: async (row, date) => {
      const ref = laterRef(row);
      await attempt("hide it", () => homeApi.snooze(ref, localInstant(date, 8, timezone)));
      // Off the list with the next read, without a receipt; Undo lives on the toast. An older receipt for the row goes too, or it would keep it.
      setReceipts((m) => new Map([...m].filter(([k]) => k !== needKey(row))));
      setPane((p) => (p?.kind === "row" && p.key === needKey(row) ? null : p));
      // #/approvals/<id> is that row's pane: with the row hidden the address would reopen it as a lone card, so clear it.
      if (card && row.kind === "approval" && (card === row.id || card === row.decision.id)) location.replace("#/");
      toast(hiddenUntil(todayIn(timezone), date), { label: "Undo", run: () => void homeApi.snooze(ref, null).then(() => reload(), (e) => fail(e, "undo")) });
      await reload();
    },
    done: async (row) => {
      if (receipts.has(needKey(row))) return;
      const act = doneAction(row);
      if (!act) return setPane({ kind: "row", key: needKey(row) });
      if (act === "done" && row.kind === "open") {
        // A to-do ticked off can be taken back, as on Tasks.
        if (row.group === "todo") return closeNow(row, row.task.id, "done", "Marked done", "do that");
        await attempt("do that", () => tasksApi.close(row.task.id, "done"));
        receipt(row, { text: "Marked done" });
      }
      else if (act === "retry") await acts.retry(row);
    },
    reply: async (row, text, said = "Comment sent") => {
      stillOpen(row);
      await attempt("send that", () => tasksApi.comment(row.task.id, text)).then(() => receipt(row, { text: said }));
    },
    dismiss: async (row) => {
      const task = row.closes ? row.task : null;
      if (receipts.has(needKey(row)) || !task) return;
      await closeNow(row, task.id, "cancelled", "Dismissed", "dismiss");
    },
    retry: async (row) => {
      if (row.kind !== "failed") return;
      await attempt("retry", () => tasksApi.retry(row.task.id)).then(() => receipt(row, { text: "Retrying" }));
    },
    resolve: (row, outcome) => attempt("save that", () => homeApi.resolve(row.write, outcome)).then(() => receipt(row, { text: outcome === "delivered" ? "Marked as arrived" : "Marked as not arrived" })),
  };
  // One task of a stopped row: the row stays for the rest.
  const retryTask = (task: string) => attempt("retry", () => tasksApi.retry(task)).then(async () => (toast("Retrying"), await reload()));
  const rejectPicked = async () => {
    setRejecting(true);
    let failed = 0;
    for (const r of picked) {
      const d = r.decision.decision!;
      try {
        await homeApi.decide(d.id, d.digest, "reject", reason.trim() || undefined);
        acts.decided(r, "reject");
      } catch (e) {
        failed++;
        if (e instanceof SignInRequired) break;
      }
    }
    setRejecting(false);
    if (failed) toast(`${failed} could not be rejected: they changed or were already handled`);
    else stopSelecting();
    void reload();
  };
  // ignore: a failed key action was already said by fail()
  const quiet = (f: () => Promise<void>) => void f().catch(() => {});
  // A to-do's title opens its task; an ask opens in Home's drawer.
  const openRow = (r: NeedRow) => (keys.setAt(needKey(r)), r.kind === "stopped" ? void (location.hash = needHref(r)) : r.group === "todo" && r.task ? void (location.hash = `#/t/${r.task.identifier}`) : setPane({ kind: "row", key: needKey(r) }));
  const keys = useNeedsKeys(live, { open: openRow, done: (r) => quiet(async () => (r.kind === "stopped" ? openRow(r) : r.kind === "open" && r.agent ? acts.reply(r, "Carry on", "Told to carry on") : acts.done(r))), dismiss: (r) => quiet(() => acts.dismiss(r)), later: (r) => quiet(() => acts.later(r, addDays(todayIn(timezone), 1))) }, front);

  // #/approvals/<id>: that row's pane, or the card read alone when it isn't in Needs you (decided, or not listed).
  const inNeeds = card ? rows.find((r) => r.kind === "approval" && (r.id === card || r.decision.id === card)) : undefined;
  const fromAddress = useRef(false);
  useEffect(() => {
    if (!card) {
      // Back from the address to Home: the pane the address opened closes with it.
      if (fromAddress.current) (fromAddress.current = false, setPane(null));
      return;
    }
    if (!data) return;
    fromAddress.current = true;
    setPane(inNeeds ? { kind: "row", key: needKey(inNeeds) } : { kind: "card", id: card });
    // When the address names a card, and when its row comes or goes (decided here or elsewhere), not on every refetch.
  }, [card, !!data, !!inNeeds]);
  const closePane = () => {
    setPane(null);
    if (card) location.replace("#/");
  };

  const first = name?.split(/\s+/)[0];
  // The header is the viewer's own clock (the browser's zone), like every other time shown; the install's timezone is for schedules and days.
  const h = hourIn(undefined);
  const hello = `Good ${h < 12 ? "morning" : h < 18 ? "afternoon" : "evening"}${first ? `, ${first}` : ""}.`;
  const now = new Date();
  const date = now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });

  if (!data) return <HomeSkeleton error={q.error} retry={reload} painted={q.painted} name={name} />;
  const gs = data.getStarted;
  const setup = gs?.phase === "open";
  // Get started asks for a channel while it is open; after it, the banner does.
  const unreached = !setup && gs?.reach.set === false;
  const todayV = todayView(data.today, data.todayRead);
  const todayCard = todayV && !setup ? <TodayCard view={todayV} /> : null;
  // The rail ends about where the list beside it does: You're waiting on shows what is left of that height, four rows at least.
  const listRows = Math.ceil(asks.length * 1.5) + (asks.length ? 1 : 0) + todos.length;
  const waitingCard = waitingOn.card(Math.max(4, listRows - (todayV && "events" in todayV ? todayV.events.filter((e) => !over(e)).length : 0) - 2));
  const links = !setup && !!day && !!(day.triage || day.week);
  const showList = asks.length > 0 || todos.length > 0 || links;
  const moreTodos = data.needs.total - data.needs.rows.length + allTodos.length - todos.length;
  const rowProps = (r: OneRow) => {
    const k = needKey(r);
    return { active: keys.at === k || (pane?.kind === "row" && pane.key === k), receipt: receipts.get(k) ?? null, leaving: leaving.has(k), onGone: () => setGone((g) => new Set(g).add(k)), linkLabel: linkLabel(r), timezone, acts, onPick: () => keys.setAt(k) };
  };
  const picking = selecting || cards.length > 1;
  // A row opens in a right drawer over the page (a full-screen sheet on a phone): Home underneath keeps its layout.
  const detail =
    pane?.kind === "row" && paneRow ? (
      <RowDetail key={`row:${pane.key}`} row={paneRow} timezone={timezone} onClose={closePane} receipt={paneReceipt?.saving ? undefined : paneReceipt} acts={acts} />
    ) : pane?.kind === "waiting" && paneWaiting ? (
      <WaitingDetail key={`waiting:${pane.id}`} w={paneWaiting} timezone={timezone} onClose={closePane} close={waitingOn.close} later={waitingOn.later} />
    ) : pane?.kind === "card" ? (
      <CardAlone key={`card:${pane.id}`} write={pane.id} onClose={closePane} />
    ) : null;

  return (
    <Page className="home" label="Home">
      <header className="home-head enter">
        <h1>{setup ? `${hello} ${setupHeadline(gs!)}` : hello}</h1>
        <p className="home-date">{date}</p>
      </header>
      <HomeChat front={front} />
      {/* Said until it is fixed: nothing sent to the owner arrives anywhere else. */}
      {unreached && (
        <Banner tone="warn" action={<LinkButton size="sm" href="#/settings/notifications">Set up</LinkButton>}>
          Aiden can't reach you away from this board, so alerts and reports are waiting.
        </Banner>
      )}
      {notify && !setup && !unreached && (
        <Banner action={<span className="home-banner-actions"><LinkButton size="sm" href="#/settings/notifications">Set up</LinkButton><Button size="sm" variant="quiet" onClick={dismissNotify}>Not now</Button></span>}>
          Get a notification on this device when something needs you.
        </Banner>
      )}
      {gs && <GetStartedCard gs={gs} reload={reload} />}
      {/* A pause stays on Home through setup and after it, until the cause is fixed, not only a notice that goes once seen. */}
      {gs && <ModelPauseCard model={gs.model} />}
      <div className="home-cols">
      {showList && (
        <section className="home-list enter" style={cssVars({ "--i": 3 })} aria-label="Your list">
          {asks.length > 0 && (
            <>
              <header className="hl-head">
                <h2 className="home-h2">Your agents are asking</h2>
                {data.needs.asks > 0 && <span className="ui-badge">{data.needs.asks}</span>}
                {picking && <span className="hl-links"><button type="button" className="link-btn home-all" aria-pressed={selecting} onClick={() => (selecting ? stopSelecting() : setSelecting(true))}>{selecting ? "Cancel" : "Select"}</button></span>}
              </header>
              <div className="hl-asks" role="listbox" aria-label="Your agents are asking">
                {asks.map((r, i) => {
                  const k = needKey(r);
                  if (r.kind === "stopped") return <StoppedRow key={k} row={r} lead={i === 0 && !selecting} active={keys.at === k} onPick={() => keys.setAt(k)} onRetry={retryTask} />;
                  return <AskRow key={k} row={r} lead={i === 0 && !selecting} {...rowProps(r)} onOpen={() => openRow(r)} onExpired={() => (receipt(r, { text: "Expired: not answered in time" }), void reload())} pick={selecting && cards.some((c) => c === r) ? { on: ticked.has(k), toggle: () => tick(k) } : undefined} />;
                })}
              </div>
              {selecting && (
                <div className="home-batch-bar" role="group" aria-label="Selected requests">
                  <span>{picked.length ? `${picked.length} selected` : "Tick the requests to decide together"}</span>
                  {rejectAsk ? (
                    <form className="home-batch-reject" onSubmit={(e) => (e.preventDefault(), void rejectPicked())}>
                      <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Why not? (optional, each agent is told)" aria-label="Reason for rejecting" autoFocus />
                      <Button type="submit" size="sm" variant="danger" disabled={!picked.length || rejecting}>{rejecting ? "Rejecting…" : `Reject ${picked.length}`}</Button>
                      <Button size="sm" variant="quiet" disabled={rejecting} onClick={() => (setRejectAsk(false), setReason(""))}>Cancel</Button>
                    </form>
                  ) : (
                    <>
                      <Button size="sm" variant="primary" disabled={!picked.length || rejecting} onClick={() => setReviewing(true)}>{picked.length ? `Review ${picked.length}` : "Review"}</Button>
                      <Button size="sm" disabled={!picked.length || rejecting} onClick={() => setRejectAsk(true)}>{picked.length ? `Reject ${picked.length}…` : "Reject…"}</Button>
                    </>
                  )}
                </div>
              )}
            </>
          )}
          {(todos.length > 0 || links) && (
            <>
              <header className="hl-head">
                <h2 className="home-h2">Your to-dos</h2>
                {!setup && day && (
                  <span className="hl-links">
                    {day.triage > 0 && <a href="#/tasks" onClick={day.open}>{day.triage} new</a>}
                    {day.week > 0 && <a href="#/tasks" onClick={day.open}>{day.week} upcoming</a>}
                    <a href="#/tasks" onClick={day.open}>Open Tasks</a>
                  </span>
                )}
              </header>
              {todos.length > 0 && (
                <div className="hl-todos" role="listbox" aria-label="Your to-dos">
                  {todos.map((r) => <TodoRow key={needKey(r)} row={r} {...rowProps(r)} onOpen={() => (keys.setAt(needKey(r)), setPane({ kind: "row", key: needKey(r) }))} />)}
                </div>
              )}
              {viewAll && allNeeds.error && <p className="home-note home-note-warn" role="alert">Couldn't load the rest: {allNeeds.error}</p>}
              {!viewAll && moreTodos > 0 && <button type="button" className="hl-more" onClick={() => setViewAll(true)}>Show {moreTodos} more</button>}
              {viewAll && allNeeds.more && <button type="button" className="hl-more" onClick={allNeeds.showMore}>Show more ({allNeeds.total - allNeeds.rows.length} left)</button>}
              {viewAll && !allNeeds.more && <button type="button" className="hl-more" onClick={() => setViewAll(false)}>Show fewer</button>}
            </>
          )}
        </section>
      )}
      {(waitingCard || todayCard) && (
        <div className="home-rail">
          {todayCard && <div className="enter" style={cssVars({ "--i": 4 })}>{todayCard}</div>}
          {waitingCard && <div className="enter" style={cssVars({ "--i": 5 })}>{waitingCard}</div>}
        </div>
      )}
      </div>
      {setup ? <Roster team={data.team} asking={askingOf(data.needs.rows)} /> : <><TeamTiles team={data.team} asking={askingOf(data.needs.rows)} noModel={gs?.model.ready === false} />{gs && <Tips gs={gs} reload={reload} />}</>}
      {detail}
      {reviewing && picked.length > 0 && <BatchReview rows={picked} onClose={() => setReviewing(false)} onDecided={(r, as) => acts.decided(r, as)} />}
    </Page>
  );
}

/** You're waiting on: the owner's open waiting-on tasks as a card (null when there are none), closed or put off in place. The kernel lists the longest quiet first. */
function useWaitingOn(waiting: Waiting[] | null, timezone: string, reload: () => Promise<void>, opened: string | null, open: (id: string) => void) {
  // Rows the owner closed here: hidden at once, back with the error if the close is refused.
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [all, setAll] = useState(false);
  const forget = (id: string) => setClosed((s) => (s.delete(id), new Set(s)));
  const refused = (e: unknown, what: string, id: string) => (forget(id), toast(`Couldn't ${what}: ${errText(e)}`));
  // The row hides at once; the read after the close is the truth, so the entry is dropped then (a task reopened later shows again).
  const close = (w: Waiting, as: "done" | "cancelled") => {
    setClosed((s) => new Set(s).add(w.id));
    tasksApi.close(w.task.id, as).then(() => reload().then(() => forget(w.id)), (e) => refused(e, `close ${w.task.title}`, w.id));
  };
  // Later: off Home until 08:00 on the day picked, as the list's is; its task keeps its date and bucket.
  const later = (w: Waiting, date: string) => {
    setClosed((s) => new Set(s).add(w.id));
    const ref = `task:${w.task.id}`;
    homeApi.snooze(ref, localInstant(date, 8, timezone)).then(
      () => {
        toast(hiddenUntil(todayIn(timezone), date), { label: "Undo", run: () => void homeApi.snooze(ref, null).then(() => reload(), (e) => toast(`Couldn't undo: ${errText(e)}`)) });
        return reload().then(() => forget(w.id));
      },
      (e) => refused(e, `hide ${w.task.title}`, w.id),
    );
  };
  const rows = (waiting ?? []).filter((w) => !closed.has(w.id));
  // Never a "Show 1 more": the line would take the row's own place.
  const card = (fits: number, shown = rows.length - fits <= 1 ? rows.length : fits) => rows.length > 0 && (
    <SectionCard title="You're waiting on" action={<a className="home-all" href="#/tasks?show=waiting">All in Tasks →</a>} flush>
      <DigestList
        items={rows.map((w) => ({
          id: `waiting:${w.id}`,
          text: w.task.title,
          meta: w.quietDays >= 1 ? `${w.quietDays}d quiet` : "Today",
          title: w.task.title,
          onOpen: () => open(w.id),
          active: opened === w.id,
          actions: (
            <>
              <Button size="sm" variant="primary" title="It arrived: close it" onClick={() => close(w, "done")}>Done</Button>
              <LaterMenu timezone={timezone} className="btn quiet sm press" onPick={(d) => later(w, d)} />
              <Button size="sm" variant="quiet" title="No longer waiting on it: cancel the task" onClick={() => close(w, "cancelled")}>Dismiss</Button>
            </>
          ),
        }))}
        limit={all ? rows.length : shown}
      />
      {rows.length > shown && <button type="button" className="hl-more" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${rows.length - shown} more`}</button>}
    </SectionCard>
  );
  return { card, rows, close, later };
}

/** Today's calendar: each event opens its meeting (the video call, else the calendar page) in a new tab. */
/** A calendar read older than this is said to be: a fresh one is not worth a line. */
const TODAY_FRESH_MS = 10 * 60_000;
/**
 * The calendar's card. The board reads it on its own timer: `read.at` is when it last landed (null: not yet, after a restart), `read.error` why the
 * newest try failed. An empty answer shows no card; one not yet read shows the card waiting, never an empty day.
 */
type TodayView = { lost: string } | { lost?: undefined; reading: true } | { lost?: undefined; reading?: false; events: NonNullable<Home["today"]>["events"]; note: string | null; warn: boolean };
function todayView(today: Home["today"], read: Home["todayRead"]): TodayView | null {
  const events = today?.events ?? [];
  if (read?.lost) return { lost: read.lost };
  if (read && read.at === null && !read.error) return { reading: true };
  const readAt = read?.at ? new Date(read.at) : undefined;
  const note = read?.error
    ? `Couldn't read your calendar${readAt ? ` since ${timeIn(undefined, readAt)}` : ""}: ${read.error}.${events.length ? " Showing what was read then." : ""}`
    : readAt && Date.now() - readAt.getTime() > TODAY_FRESH_MS
      ? `Calendar read at ${timeIn(undefined, readAt)}`
      : null;
  return events.length || note ? { events, note, warn: !!read?.error } : null;
}
/** A calendar whose sign-in stopped: the product by name, and the way back. */
function TodayLost({ connection }: { connection: string }) {
  const conns = useQuery(QUERIES.connections).data;
  return (
    <SectionCard title="Today" flush>
      <p className="home-note home-note-warn" role="status">{andList(productNames([connection], conns ? [...conns.tiles, ...conns.added] : []))} isn't connected. <a href="#/connections">Connect</a></p>
    </SectionCard>
  );
}
const over = (e: { end?: string | undefined; all_day: boolean }) => !e.all_day && !!e.end && Date.parse(e.end) < Date.now();
function TodayCard({ view }: { view: TodayView }) {
  const [all, setAll] = useState(false);
  if (view.lost !== undefined) return <TodayLost connection={view.lost} />;
  if (view.reading) {
    return (
      <SectionCard title="Today" flush>
        <p className="home-note" role="status">Reading your calendar…</p>
      </SectionCard>
    );
  }
  const { events, note } = view;
  const ended = events.filter(over);
  const next = events.find((e) => !e.all_day && Date.parse(e.start) > Date.now());
  return (
    <SectionCard title="Today" meta={events.length ? `${events.length} event${events.length === 1 ? "" : "s"}` : undefined} flush>
      {events.length > 0 && (
        <DigestList
          items={(all ? events : events.filter((e) => !over(e))).map((e) => ({ id: e.id, face: <span className={`home-time${e === next ? " next" : over(e) ? " over" : ""}`}>{e.all_day ? "All day" : timeIn(undefined, new Date(e.start))}</span>, text: e.title, ...(e.url ? { external: e.url } : {}), ...(e.prep ? { link: { label: "Prep ready", href: `#/t/${e.prep}` } } : {}) }))}
          limit={events.length}
        />
      )}
      {ended.length > 0 && <button type="button" className="hl-more" onClick={() => setAll(!all)}>{all ? "Hide earlier" : `Show ${ended.length} earlier`}</button>}
      {note && <p className={`home-note${view.warn ? " home-note-warn" : ""}`} role="status">{note}</p>}
    </SectionCard>
  );
}

/** Home's shape while its one read is on its way: the grid's blocks, never a spinner. */
function HomeSkeleton({ error, retry, painted, name }: { error: string; retry: () => void; painted?: HomePainted | undefined; name?: string | undefined }) {
  const first = name?.split(/\s+/)[0];
  const hour = hourIn(undefined);
  const hello = painted ? `Good ${hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening"}${first ? `, ${first}` : ""}.` : "";
  return (
    <Page className="home" label="Home">
      <header className="home-head">
        {painted ? <h1>{hello}</h1> : (<><Bone w={180} h={14} /><Bone w="min(640px, 90%)" h={34} /></>)}
      </header>
      {error && (
        <Banner tone="danger" action={<Button size="sm" onClick={retry}>Try again</Button>}>
          Couldn't load Home: {error}
        </Banner>
      )}
      {painted && !error && <Banner>Showing what this device last saw, from {timeIn(undefined, new Date(painted.asOf))}. Updating…</Banner>}
      <Bone h={50} className="home-bone" />
      <div className="home-cols" aria-busy="true" aria-label="Loading">
        <Bone h={460} className="home-bone" />
        <div className="home-rail">
          {painted?.today && painted.today.events.length > 0 ? <TodayCard view={{ events: painted.today.events, note: null, warn: false }} /> : <Bone h={190} className="home-bone" />}
          <Bone h={240} className="home-bone" />
        </div>
      </div>
      {painted && painted.team.length > 0 && <TeamTiles team={painted.team} asking={new Set()} pending />}
    </Page>
  );
}
