// Home (#/): the board's front page. What needs the owner, answered in place (J/K, E, S); what the team did since he last
// looked; his world (who he waits on, today's calendar); the teammates. One read (GET /api/home), and a block with no source or
// no data is left out, never shown empty. #/approvals/<id> opens that card in the detail drawer.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { HttpStatusError, SignInRequired } from "./kernel";
import { StaleAnswer } from "./kernel-tasks";
import { homeApi, type FaceRef, type Home, type HomePainted, type NeedRow, type SinceItem, type Waiting } from "./kernel-home";
import { tasksApi } from "./kernel-tasks";
import { asks } from "./ApprovalCard";
import { BatchReview, type CardRow } from "./BatchReview";
import { CardAlone, RowDetail, WaitingDetail, type Acts, type Receipt } from "./HomeDrawer";
import { LaterMenu, localInstant } from "./LaterMenu";
import { doneAction, needDom, needKey, laterRef, useNeedsKeys } from "./needs";
import { useHome } from "./queries";
import { clearDelivered, hereId, pushSupported } from "./phone";
import { GetStartedCard, HomeAsk, ModelPauseCard, Tips } from "./GettingStarted";
import { Bone } from "./Skeleton";
import { Banner, Button, Input, LinkButton, DigestList, DigestRow, type DigestItem, Face, faceProps, Kbd, Monogram, Page, SectionCard, Tile, type FaceState } from "./ui";
import { addDays, ago, clockOpts, todayIn, untilLabel } from "./util";
import "./home.css";

/** How long a handled row shows its receipt before it slides away (home.css `need-out`). */
const NOTIFY_KEY = "aidenhq.notify-ask";
const RECEIPT_MS = 1800;
type Toast = (text: string, action?: { label: string; run: () => void }) => void;
/** What the detail drawer shows: a Needs row (by its key), a You're waiting on row (by its task's id), or a card that isn't in Needs (#/approvals/<id>). */
type Pane = { kind: "row"; key: string } | { kind: "waiting"; id: string } | { kind: "card"; id: string } | null;

const WORDS = ["Nothing", "One thing", "Two things", "Three things", "Four things", "Five things", "Six things", "Seven things", "Eight things", "Nine things", "Ten things"];
/** "Three things need you; the rest is handled." Empty when nothing does: Needs you only counts what teammates ask, so "nothing" would overclaim. */
function needsLine(n: number): string {
  if (!n) return "";
  return `${WORDS[n] ?? `${n} things`} need${n === 1 ? "s" : ""} you; the rest is handled.`;
}
/** What Later's toast says: "Hidden until tomorrow", else "Hidden until Fri". */
const hiddenUntil = (today: string, date: string) => (date === addDays(today, 1) ? "Hidden until tomorrow" : `Hidden until ${untilLabel(today, date)}`);
const hourIn = (tz: string | undefined, d = new Date()) => Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: tz }).format(d));
const timeIn = (tz: string | undefined, d: Date) => new Intl.DateTimeFormat(undefined, { ...clockOpts(), timeZone: tz }).format(d);
const faceState = (s: string): FaceState => (s === "working" || s === "queued" ? "working" : s === "failing" || s === "waiting" ? "needs" : "idle");
const face = (t: FaceRef, size: number, state: FaceState = "idle") => <Face seed={t.key} state={state} size={size} label={t.name} />;
/** The one line a row shows of someone's words. */
const firstLine = (s: string) => s.trim().split("\n", 1)[0] ?? "";

/** The owner's own tasks as Tasks counts them: today's, and the sizes of New and Upcoming. */
export type Day = { today: { id: string; identifier: string; title: string; chip?: string; carried?: number }[]; triage: number; week: number; /** Opens Tasks on Mine (the list these counts come from). */ open: () => void };

/** The since window of this visit: the first read's items, kept while the owner reads, plus what arrives after (a read marks
 * Home seen, so a later read lists only the new items). Leaving Home ends the visit. */
type Visit = { items: SinceItem[]; position: string; clamped: boolean; total: number | null };
const itemKey = (i: SinceItem) => `${i.at}|${i.kind}|${i.task?.id ?? ""}|${i.text.text}`;
function useVisitSince(data: Home | undefined, fresh: boolean): Visit | null {
  const [visit, setVisit] = useState<Visit | null>(null);
  useEffect(() => {
    if (!data || !fresh) return;
    const s = data.since;
    setVisit((v) => {
      if (!v) return { items: s.items, position: s.position, clamped: s.clamped, total: s.total };
      const have = new Set(v.items.map(itemKey));
      const added = s.items.filter((i) => !have.has(itemKey(i)));
      if (!added.length && s.position === v.position) return v;
      return { items: [...added, ...v.items].sort((a, b) => b.at.localeCompare(a.at)), position: s.position, clamped: v.clamped, total: v.total === null ? null : v.total + added.length };
    });
  }, [data, fresh]);
  return visit;
}

/** The full Needs you list ("View all N"): pages of 100 read from the top, refreshed whenever Home is, until `want` rows are in. */
const NEEDS_PAGE = 100;
const NO_ROWS: NeedRow[] = [];
function useAllNeeds(open: boolean, asOf: string | undefined, onSignIn: () => void) {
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
      } while (got.length < Math.min(want, all));
      if (live) (setRows(got), setTotal(all), setError(""));
    })().catch((e) => live && (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message)));
    return () => void (live = false);
  }, [open, asOf, want, onSignIn]);
  return { rows: open ? rows : NO_ROWS, total, error, more: open && rows.length < total, showMore: () => setWant((w) => w + NEEDS_PAGE) };
}

/** `front`: Home is the page in front, no overlay (a task, a run) over it: only then do its keys work. `day`: the owner's tasks
 * (Your day); `onDone` checks one off, as Tasks does. */
export function HomeView({ card, name, onSignIn, toast, mobile, timezone, front, day, onDone }: { card?: string; name?: string; onSignIn: () => void; toast: Toast; mobile: boolean; timezone: string; front: boolean; day?: Day; onDone?: (id: string) => void }) {
  const q = useHome(onSignIn);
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
  const allNeeds = useAllNeeds(viewAll, data?.asOf, onSignIn);
  // The newest rows Home read, then (View all) the rest of the list below them.
  const listedNeeds = useMemo(() => {
    const top = data?.needs.rows ?? [];
    return [...top, ...allNeeds.rows.filter((r) => !top.some((n) => needKey(n) === needKey(r)))];
  }, [data?.needs.rows, allNeeds.rows]);
  const waitingOn = useWaitingOn(data?.waiting.rows ?? null, timezone, toast, reload, pane?.kind === "waiting" ? pane.id : null, (id) => setPane({ kind: "waiting", id }), onSignIn);
  // The live refresh is App's (one settled read of this same query serves its badge and this page).
  // A snapshot loaded before this visit (an earlier one's) shows while this visit's own read runs; only a read of this visit is marked seen.
  const fresh = !!data && !q.stale;
  const since = useVisitSince(data, fresh);
  // Answered and decided rows keep their receipt for this visit, even when a refetch still lists them: it is what marks the row
  // handled. The row shows the receipt briefly, then slides away (`leaving`); it is `gone` once the slide has ended.
  const [receipts, setReceipts] = useState<Map<string, Receipt>>(() => new Map());
  // A row's first outcome stands for the visit: Later (its own request in flight) can't replace a decision that just landed,
  // and its Undo can't claim to reverse one. Clearing a receipt (Undo) is still allowed.
  const receipt = useCallback((row: NeedRow, r: Omit<Receipt, "row"> | null) => setReceipts((m) => { const k = needKey(row); if (r && m.has(k)) return m; const n = new Map(m); if (r) n.set(k, { ...r, row }); else n.delete(k); return n; }), []);
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef(new Map<string, number>());
  useEffect(() => {
    const t = timers.current;
    for (const k of receipts.keys()) if (!t.has(k)) t.set(k, window.setTimeout(() => setLeaving((s) => new Set(s).add(k)), RECEIPT_MS));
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
  // drawer keeps it); one row per kind and id, newest first.
  const rows = useMemo(() => {
    const kept = new Map<string, NeedRow>();
    for (const { row } of receipts.values()) if (!listedNeeds.some((n) => needKey(n) === needKey(row))) kept.set(needKey(row), row);
    return [...listedNeeds, ...kept.values()].sort((a, b) => b.since.localeCompare(a.since));
  }, [listedNeeds, receipts]);
  const shown = rows.filter((r) => !receipts.has(needKey(r)) || !gone.has(needKey(r)));
  const live = shown.filter((r) => !receipts.has(needKey(r)));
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

  // Home is marked seen once its Since card has been on screen: the visit's first snapshot, then only a later one that lists
  // something newer than the last mark. (A mark emits `home`, which refetches: marking every snapshot would loop.)
  const marked = useRef<string | null>(null);
  const [sinceEl, setSinceEl] = useState<HTMLElement | null>(null);
  const [sinceInView, setSinceInView] = useState(false);
  useEffect(() => {
    setSinceInView(false);
    if (!sinceEl) return;
    const io = new IntersectionObserver((es) => setSinceInView(es.some((e) => e.isIntersecting)), { threshold: 0.25 });
    io.observe(sinceEl);
    return () => io.disconnect();
  }, [sinceEl]);
  // The drawer covers Home: what is behind it hasn't been seen. Only a drawer that is rendered covers it: its row may be gone.
  const paneRow = pane?.kind === "row" ? rows.find((r) => needKey(r) === pane.key) : undefined;
  const paneWaiting = pane?.kind === "waiting" ? waitingOn.rows.find((w) => w.id === pane.id) : undefined;
  const sheetOpen = pane?.kind === "card" || !!paneRow || !!paneWaiting;
  const hasSince = !!since && since.items.length > 0;
  const sinceReady = !hasSince || (sinceInView && !sheetOpen);
  useLayoutEffect(() => {
    if (!front || !data || !fresh || !sinceReady || marked.current === data.asOf) return;
    // The read lists the newest entries only: with older ones out of sight, "seen" is the owner's to say ("Mark all as seen" on the card).
    if (data.since.total !== null && data.since.total > data.since.items.length) return;
    const last = marked.current;
    if (last && !data.since.items.some((i) => i.at > last)) return;
    const asOf = data.asOf;
    const f = requestAnimationFrame(() => {
      if (document.visibilityState !== "visible" || marked.current === asOf) return;
      marked.current = asOf;
      // ignore: marking Home seen is best effort
      void homeApi.seen(data.since.position).catch(() => {});
    });
    return () => cancelAnimationFrame(f);
  }, [data, fresh, front, sinceReady]);

  // A Later snooze ends at 08:00 in the owner's timezone with no event: read Home again at the next 08:00.
  useEffect(() => {
    const today = todayIn(timezone);
    let at = Date.parse(localInstant(today, 8, timezone));
    if (at <= Date.now()) at = Date.parse(localInstant(addDays(today, 1), 8, timezone));
    const t = window.setTimeout(() => void reload(), Math.max(0, at - Date.now()) + 1000);
    return () => clearTimeout(t);
  }, [timezone, reload, data?.asOf]);

  const fail = (e: unknown, what: string) => {
    if (e instanceof SignInRequired) return onSignIn();
    if (e instanceof StaleAnswer) toast(e.message);
    else if (e instanceof HttpStatusError && e.status === 409) toast("Already handled, or it changed");
    else toast(`Couldn't ${what}: ${(e as Error).message}`);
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
  const acts: Acts = {
    answer: (row, text) => attempt("answer", () => homeApi.answer(row.task.id, text, row.wait)).then(() => receipt(row, { text: `Sent: ${text}` })),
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
      if (act === "done" && row.kind === "open") await attempt("do that", () => homeApi.close(row.task.id, "done")).then(() => receipt(row, { text: "Marked done" }));
      else if (act === "retry") await acts.retry(row);
    },
    dismiss: async (row) => {
      if (receipts.has(needKey(row)) || row.kind !== "open") return;
      await attempt("dismiss", () => homeApi.close(row.task.id, "cancelled")).then(() => receipt(row, { text: "Dismissed" }));
    },
    retry: async (row) => {
      if (row.kind !== "failed") return;
      await attempt("retry", () => homeApi.retry(row.task.id)).then(() => receipt(row, { text: "Retrying" }));
    },
    resolve: (row, outcome) => attempt("save that", () => homeApi.resolve(row.write, outcome)).then(() => receipt(row, { text: outcome === "delivered" ? "Marked as arrived" : "Marked as not arrived" })),
  };
  // Reopen: an agent closed the owner's task and it is still closed; the task is open again for them.
  const reopen = (task: string) => tasksApi.reopen(task).then(() => void reload(), (e) => (fail(e, "reopen it"), Promise.reject(e)));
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
  const keys = useNeedsKeys(live, { open: (r) => setPane({ kind: "row", key: needKey(r) }), done: (r) => quiet(() => acts.done(r)), dismiss: (r) => quiet(() => acts.dismiss(r)), later: (r) => quiet(() => acts.later(r, addDays(todayIn(timezone), 1))) }, front);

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
  const hello = `Good ${h < 12 ? "morning" : h < 18 ? "afternoon" : "evening"}${first ? `, ${first}` : ""}. `;
  const now = new Date();
  const date = `${now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })} · ${timeIn(undefined, now)}`;

  if (!data) return <HomeSkeleton error={q.error} retry={reload} painted={q.painted} name={name} />;
  const gs = data.getStarted;
  const sinceCard = hasSince && <SinceCard visit={since} reopen={reopen} markSeen={() => homeApi.seen(data.since.position).then(() => reload())} />;
  const todayV = todayView(data.today, data.todayRead);
  const todayCard = todayV ? <TodayCard view={todayV} /> : null;
  // The rows still open here: an answered row leaves the count at once, before the kernel catches up.
  const handledListed = [...receipts.values()].filter((r) => data.needs.rows.some((n) => needKey(n) === needKey(r.row))).length;
  const n = Math.max(0, data.needs.total - handledListed);
  const more = data.needs.total > data.needs.rows.length;
  // A row opens in a right drawer over the page (a full-screen sheet on a phone): Home underneath keeps its layout.
  const detail =
    pane?.kind === "row" && paneRow ? (
      <RowDetail key={`row:${pane.key}`} row={paneRow} timezone={timezone} onClose={closePane} onSignIn={onSignIn} receipt={receipts.get(needKey(paneRow))} acts={acts} />
    ) : pane?.kind === "waiting" && paneWaiting ? (
      <WaitingDetail key={`waiting:${pane.id}`} w={paneWaiting} timezone={timezone} onClose={closePane} onSignIn={onSignIn} close={waitingOn.close} later={waitingOn.later} />
    ) : pane?.kind === "card" ? (
      <CardAlone key={`card:${pane.id}`} write={pane.id} onClose={closePane} onSignIn={onSignIn} />
    ) : null;

  return (
    <Page className="home" label="Home">
      <header className="home-head enter">
        <p className="home-date">{date}</p>
        <h1>{`${hello}${needsLine(n)}`.trim()}</h1>
      </header>
      {notify && gs?.phase !== "open" && (
        <Banner action={<span className="home-banner-actions"><LinkButton size="sm" variant="primary" href="#/settings/notifications">Set up</LinkButton><Button size="sm" variant="quiet" onClick={dismissNotify}>Not now</Button></span>}>
          Get a notification on this device when something needs you.
        </Banner>
      )}
      {gs && <GetStartedCard gs={gs} reload={reload} onSignIn={onSignIn} />}
      {/* A pause stays on Home through setup and after it, until the cause is fixed, not only a notice that goes once seen. */}
      {gs && <ModelPauseCard model={gs.model} />}
      {gs && gs.phase === "open" && <HomeAsk secondary />}
      {day && onDone && <YourDay day={day} onDone={onDone} />}
      {/* Two rows of two equal halves on one grid: Needs you | You're waiting on, then Today | Since you last looked. A lone card takes its row. */}
      {(shown.length > 0 || waitingOn.card) && (
        <div className="home-pair">
          {shown.length > 0 && (
            <div className="home-needs home-pair-cell enter" style={{ "--i": 3 } as CSSProperties}>
              <SectionCard
                title="Needs you"
                count={n || undefined}
                flush
                action={
                  <>
                    {!mobile && live.length > 0 && (
                      <span className="home-keys" aria-hidden>
                        <Kbd>J</Kbd><Kbd>K</Kbd> move <Kbd>E</Kbd> done <Kbd>S</Kbd> later
                      </span>
                    )}
                    {cards.length > 0 && <button type="button" className="link-btn home-all" aria-pressed={selecting} onClick={() => (selecting ? stopSelecting() : setSelecting(true))}>{selecting ? "Cancel" : "Select"}</button>}
                    {(more || viewAll) && <button type="button" className="link-btn home-all" aria-expanded={viewAll} onClick={() => setViewAll(!viewAll)}>{viewAll ? "Newest only" : `View all ${data.needs.total}`}</button>}
                  </>
                }
              >
                <div className="ui-digest" role="listbox" aria-label="Needs you" aria-activedescendant={keys.at ? needDom(live.find((r) => needKey(r) === keys.at)!) : undefined} tabIndex={-1}>
                  {shown.map((r, i) => {
                    const k = needKey(r);
                    return (
                      <div key={k} id={needDom(r)} className={leaving.has(k) ? "need-out" : undefined} onAnimationEnd={leaving.has(k) ? () => setGone((g) => new Set(g).add(k)) : undefined} role="option" aria-selected={keys.at === k} onClick={() => keys.setAt(k)}>
                        <NeedLine row={r} i={i} active={keys.at === k || (pane?.kind === "row" && pane.key === k)} pick={selecting && cards.includes(r as CardRow) ? { on: ticked.has(k), toggle: () => tick(k) } : undefined} receipt={receipts.get(k) ?? null} onOpen={() => (keys.setAt(k), setPane({ kind: "row", key: k }))} timezone={timezone} acts={acts} />
                      </div>
                    );
                  })}
                </div>
                {viewAll && allNeeds.error && <p className="home-sub" role="alert">Couldn't load the rest: {allNeeds.error}</p>}
                {allNeeds.more && <button type="button" className="link-btn home-all home-more-needs" onClick={allNeeds.showMore}>Show more ({allNeeds.total - allNeeds.rows.length} left)</button>}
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
              </SectionCard>
            </div>
          )}
          {waitingOn.card && <div className="home-pair-cell enter" style={{ "--i": 4 } as CSSProperties}>{waitingOn.card}</div>}
        </div>
      )}
      {(todayCard || sinceCard) && (
        <div className="home-pair">
          {todayCard && <div className="home-pair-cell enter" style={{ "--i": 5 } as CSSProperties}>{todayCard}</div>}
          {sinceCard && <div className="home-side home-pair-cell enter" style={{ "--i": 6 } as CSSProperties}><div ref={setSinceEl}>{sinceCard}</div></div>}
        </div>
      )}
      {gs && <Tips gs={gs} reload={reload} />}
      <TeamRow team={data.team} />
      {detail}
      {reviewing && picked.length > 0 && <BatchReview rows={picked} onClose={() => setReviewing(false)} onDecided={(r, as) => acts.decided(r, as)} onSignIn={onSignIn} />}
    </Page>
  );
}

/** One Needs you row: who asks and what, its age, and its buttons (shown on hover or focus). */
function NeedLine({ row, i, active, pick, receipt, onOpen, timezone, acts }: { row: NeedRow; i: number; active: boolean; pick?: { on: boolean; toggle: () => void }; receipt: Receipt | null; onOpen: () => void; timezone: string; acts: Acts }) {
  const who = row.kind === "open" ? row.task.title : (row.agent?.name ?? "An agent");
  const text =
    row.kind === "open" ? "Waiting for your reply"
    // With one-tap options the row says the question they answer, not only the ask's lead-in.
    : row.kind === "answer" ? (oneTap(row) ? row.questions[0]!.question : firstLine(row.question.text)) || row.task.title
    : row.kind === "approval" ? `Approve ${asks(row.decision)}?`
    : row.kind === "failed" ? `Couldn't finish: ${row.task.title}`
    : `Did it arrive? ${row.task.title}`;
  const mark = row.agent ? face(row.agent, 24, "needs") : <Monogram name={who} size={24} />;
  return (
    <DigestRow
      d={{
        id: needKey(row),
        i,
        ...(pick ? { lead: <input type="checkbox" className="home-pick" checked={pick.on} onChange={pick.toggle} aria-label={`Select: ${who}, ${text}`} /> } : {}),
        face: mark,
        text: <><b>{who}</b> · {text}</>,
        title: `${who}: ${text}`,
        meta: row.kind === "open" ? `Waiting ${ago(row.since)}` : ago(row.since),
        active,
        onOpen,
        receipt: receipt ? { text: receipt.text, ...(receipt.onUndo ? { onUndo: receipt.onUndo } : {}) } : null,
        actions: <RowActions row={row} timezone={timezone} acts={acts} onOpen={onOpen} />,
      }}
    />
  );
}

/** An ask with one single-choice question: answered on the row. */
const oneTap = (row: Extract<NeedRow, { kind: "answer" }>) => row.questions.length === 1 && !row.questions[0]!.multi && row.options.length > 0;

/** A row's buttons: Review for a card (decided in its drawer), Done and Dismiss for a person waiting, Retry for failed work; Later hides it. Anything else is answered in the drawer the row opens. */
function RowActions({ row, timezone, acts, onOpen }: { row: NeedRow; timezone: string; acts: Acts; onOpen: () => void }) {
  const [busy, setBusy] = useState(false);
  // A failed action was already said (a toast); the buttons come back for another try.
  // ignore: a failed action was already said (a toast)
  const run = (f: () => Promise<void>) => async () => (setBusy(true), await f().catch(() => {}), setBusy(false));
  const later = <LaterMenu timezone={timezone} className="btn quiet sm press" disabled={busy} onPick={(d) => run(() => acts.later(row, d))()} />;
  // A card is decided in its drawer, where the whole request it covers shows.
  if (row.kind === "approval")
    return (
      <>
        <Button size="sm" variant="primary" className="press" disabled={busy} onClick={onOpen}>Review</Button>
        {later}
      </>
    );
  if (row.kind === "open")
    return (
      <>
        <Button size="sm" variant="primary" className="press" disabled={busy} onClick={run(() => acts.done(row))}>Done</Button>
        {later}
        <Button size="sm" variant="quiet" className="press" disabled={busy} onClick={run(() => acts.dismiss(row))}>Dismiss</Button>
      </>
    );
  if (row.kind === "failed")
    return (
      <>
        <Button size="sm" variant="primary" className="press" disabled={busy} onClick={run(() => acts.retry(row))}>Retry</Button>
        {later}
      </>
    );
  // An ask with one single-choice question is answered on the row: its first three options (the first is the agent's recommendation), a longer reply in the drawer.
  if (row.kind === "answer" && oneTap(row))
    return (
      <>
        {row.options.slice(0, 3).map((o, i) => (
          <Button key={o} size="sm" variant={i === 0 ? "primary" : undefined} className="press" title={o} disabled={busy} onClick={run(() => acts.answer(row, o))}>{o}</Button>
        ))}
        <Button size="sm" variant="quiet" className="press" disabled={busy} onClick={onOpen}>Other…</Button>
        {later}
      </>
    );
  return (
    <>
      <Button size="sm" variant="primary" className="press" onClick={onOpen}>{row.kind === "answer" ? "Answer" : "Check"}</Button>
      {later}
    </>
  );
}

/** Today's tasks, checked off in place, beside what is new and what is upcoming; both tiles open Tasks. Left out when there is nothing. */
const DAY_ROWS = 6;
function YourDay({ day, onDone }: { day: Day; onDone: (id: string) => void }) {
  if (!day.today.length && !day.triage && !day.week) return null;
  return (
    <section className="home-day enter" style={{ "--i": 3 } as CSSProperties} aria-label="Your day">
      <div className="home-day-tasks">
        <header className="home-day-head">
          <h2 className="home-h2">Your day</h2>
          <span className="home-sub">{day.today.length === 1 ? "1 task" : `${day.today.length} tasks`} for today</span>
          <a className="home-day-open" href="#/tasks" onClick={day.open}>Open Tasks →</a>
        </header>
        {day.today.slice(0, DAY_ROWS).map((t) => <DayRow key={t.id} task={t} onDone={onDone} />)}
        {!day.today.length && <p className="home-clear">Nothing planned for today.</p>}
        {day.today.length > DAY_ROWS && <a className="home-day-more" href="#/tasks" onClick={day.open}>{day.today.length - DAY_ROWS} more in Tasks →</a>}
      </div>
      <div className="home-day-stats">
        <a className="home-stat" href="#/tasks" onClick={day.open} style={{ "--v": "var(--warn)" } as CSSProperties}>
          <span className="home-stat-k"><i />New</span>
          <b>{day.triage}</b>
          <span className="home-stat-go">Review →</span>
        </a>
        <a className="home-stat" href="#/tasks" onClick={day.open} style={{ "--v": "var(--later)" } as CSSProperties}>
          <span className="home-stat-k"><i />Upcoming</span>
          <b>{day.week}</b>
          <span className="home-stat-go">Plan ahead →</span>
        </a>
      </div>
    </section>
  );
}

/** Checking a task off in place: the row strikes through for a beat, then `onDone` runs (and the row leaves). */
function DayRow({ task, onDone }: { task: Day["today"][number]; onDone: (id: string) => void }) {
  const [done, setDone] = useState(false);
  // The update runs even if the row has unmounted by then (a tab switch): only the strike-through is the row's.
  const check = () => {
    setDone(true);
    setTimeout(() => onDone(task.id), 320);
  };
  return (
    <div className={`home-day-row${done ? " done" : ""}`}>
      <button type="button" role="checkbox" aria-checked={done} aria-label={`Mark done: ${task.title}`} className="home-chk" onClick={check} />
      <a className="home-day-ttl" href={`#/t/${task.identifier}`} title={task.title}>{task.title}</a>
      {task.chip && <span className="home-day-chip">{task.chip}</span>}
      {task.carried ? <span className="home-day-when">Carried {task.carried}d</span> : null}
    </div>
  );
}

/** What Since says of an item: the task, with how it ended. */
const sinceText = (i: SinceItem) => (i.kind === "done" ? `Done: ${i.text.text}` : i.kind === "closed" ? `Closed: ${i.text.text}` : i.text.text);
const groupsOf = (items: SinceItem[]) => {
  const by = new Map<string, SinceItem[]>();
  for (const i of items) by.set(i.agent?.key ?? "", [...(by.get(i.agent?.key ?? "") ?? []), i]);
  return [...by.values()];
};
/** A system notice has no teammate: it carries the AidenHQ mark, at the size of the face it stands in for. */
const sinceFace = (a: FaceRef | null, size: number) => (a ? face(a, size) : <img className="home-since-mark" src="/icon.png" alt="" style={{ width: size, height: size }} />);

/** The top of what changed, grouped by teammate; "All N" opens every item in place, under the card. */
function SinceCard({ visit, reopen, markSeen }: { visit: Visit; reopen: (task: string) => Promise<unknown>; markSeen: () => Promise<unknown> }) {
  const [all, setAll] = useState(false);
  const [marked, setMarked] = useState(false);
  // Items reopened here: Reopen gives way to a note, since the item keeps its place for the visit.
  const [reopened, setReopened] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const extras = (i: SinceItem): Pick<DigestItem, "meta" | "actions"> => {
    const k = itemKey(i);
    if (!i.reopen || !i.task) return {};
    if (reopened.has(k)) return { meta: "Reopened" };
    const task = i.task.id;
    // ignore: a failed reopen was already said (a toast); the button comes back
    const go = () => (setBusy(k), reopen(task).then(() => setReopened((s) => new Set(s).add(k)), () => {}).finally(() => setBusy(null)));
    return { actions: <Button size="sm" variant="primary" className="press" disabled={busy === k} title="Open the task again for its teammate" onClick={() => void go()}>Reopen</Button> };
  };
  const groups = useMemo(() => groupsOf(visit.items), [visit.items]);
  const total = visit.total ?? visit.items.length;
  return (
    <SectionCard
      title="Since you last looked"
      meta={visit.clamped ? "Showing the last 14 days" : undefined}
      flush
      action={visit.items.length > Math.min(3, groups.length) ? <button type="button" className="link-btn home-all" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Fewer" : `All ${total} →`}</button> : undefined}
    >
      {all ? (
        <div className="home-since-all">
          {total > visit.items.length && (
            <p className="home-sub">
              Showing the newest {visit.items.length} of {total}.{" "}
              <button type="button" className="link-btn" disabled={marked} onClick={() => void markSeen().then(() => setMarked(true), () => {})}>{marked ? "Marked as seen" : "Mark all as seen"}</button>
            </p>
          )}
          {groups.map((g) => (
            <section key={g[0]!.agent?.key ?? "none"}>
              {g[0]!.agent && <b className="home-since-who">{g[0]!.agent.name}</b>}
              <DigestList items={g.map((i, k) => ({ id: `${i.at}-${k}`, text: sinceText(i), title: i.text.text, meta: ago(i.at), open: i.task ? `#/t/${i.task.identifier}` : undefined, ...extras(i) }))} limit={g.length} />
            </section>
          ))}
        </div>
      ) : (
        <DigestList
          items={groups.map((g) => {
            const latest = g[0]!;
            return { id: latest.agent?.key ?? "none", face: sinceFace(latest.agent, 26), text: g.length > 1 ? <>{sinceText(latest)} <span className="home-more">+{g.length - 1} more</span></> : sinceText(latest), title: sinceText(latest), open: latest.task ? `#/t/${latest.task.identifier}` : undefined, ...extras(latest) };
          })}
          limit={3}
        />
      )}
    </SectionCard>
  );
}

/** You're waiting on: the owner's open waiting-on tasks as a card (null when there are none), closed or put off in place. The kernel lists the longest quiet first. */
function useWaitingOn(waiting: Waiting[] | null, timezone: string, toast: Toast, reload: () => Promise<void>, opened: string | null, open: (id: string) => void, onSignIn: () => void) {
  // Rows the owner closed here: hidden at once, back with the error if the close is refused.
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const forget = (id: string) => setClosed((s) => (s.delete(id), new Set(s)));
  const refused = (e: unknown, what: string, id: string) => (forget(id), e instanceof SignInRequired ? onSignIn() : toast(`Couldn't ${what}: ${(e as Error).message}`));
  // The row hides at once; the read after the close is the truth, so the entry is dropped then (a task reopened later shows again).
  const close = (w: Waiting, as: "done" | "cancelled") => {
    setClosed((s) => new Set(s).add(w.id));
    homeApi.close(w.task.id, as).then(() => reload().then(() => forget(w.id)), (e) => refused(e, `close ${w.task.title}`, w.id));
  };
  // Later: off Home until 08:00 on the day picked, as Needs you's is; its task keeps its date and bucket.
  const later = (w: Waiting, date: string) => {
    setClosed((s) => new Set(s).add(w.id));
    const ref = `task:${w.task.id}`;
    homeApi.snooze(ref, localInstant(date, 8, timezone)).then(
      () => {
        toast(hiddenUntil(todayIn(timezone), date), { label: "Undo", run: () => void homeApi.snooze(ref, null).then(() => reload(), (e) => toast(`Couldn't undo: ${(e as Error).message}`)) });
        return reload().then(() => forget(w.id));
      },
      (e) => refused(e, `hide ${w.task.title}`, w.id),
    );
  };
  const rows = (waiting ?? []).filter((w) => !closed.has(w.id));
  const card = rows.length > 0 && (
    <SectionCard title="You're waiting on" meta={`${rows.length} open`} action={<a className="home-all" href="#/tasks?show=waiting">All in Tasks →</a>} flush>
      <DigestList
        items={rows.map((w) => ({
          id: `waiting:${w.id}`,
          face: <Monogram name={w.task.title} size={24} />,
          text: w.task.title,
          title: w.task.title,
          meta: w.quietDays >= 1 ? `${w.quietDays}d quiet` : "Today",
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
        limit={rows.length}
      />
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
type TodayView = { reading: true } | { reading?: false; events: NonNullable<Home["today"]>["events"]; note: string | null; warn: boolean };
function todayView(today: Home["today"], read: Home["todayRead"]): TodayView | null {
  const events = today?.events ?? [];
  if (read && read.at === null && !read.error) return { reading: true };
  const readAt = read?.at ? new Date(read.at) : undefined;
  const note = read?.error
    ? `Couldn't read your calendar${readAt ? ` since ${timeIn(undefined, readAt)}` : ""}: ${read.error}.${events.length ? " Showing what was read then." : ""}`
    : readAt && Date.now() - readAt.getTime() > TODAY_FRESH_MS
      ? `Calendar read at ${timeIn(undefined, readAt)}`
      : null;
  return events.length || note ? { events, note, warn: !!read?.error } : null;
}
function TodayCard({ view }: { view: TodayView }) {
  if (view.reading) {
    return (
      <SectionCard title="Today" flush>
        <p className="home-note" role="status">Reading your calendar…</p>
      </SectionCard>
    );
  }
  const { events, note } = view;
  return (
    <SectionCard title="Today" meta={events.length ? `${events.length} event${events.length === 1 ? "" : "s"}` : undefined} flush>
      {events.length > 0 && (
        <DigestList
          items={events.map((e) => ({ id: e.id, face: <span className="home-time">{e.all_day ? "All day" : timeIn(undefined, new Date(e.start))}</span>, text: e.title, ...(e.url ? { external: e.url } : {}), ...(e.prep ? { link: { label: "Prep ready", href: `#/t/${e.prep}` } } : {}) }))}
          limit={events.length}
        />
      )}
      {note && <p className={`home-note${view.warn ? " home-note-warn" : ""}`} role="status">{note}</p>}
    </SectionCard>
  );
}

const STATE_WORDS: Record<Home["team"][number]["state"], string | undefined> = { working: "Working now", queued: "Queued", waiting: "Waiting on someone", idle: undefined, failing: "Needs a look", paused: "Paused" };

/** The whole team, then Hire a teammate (#/agents/hire). */
function TeamRow({ team }: { team: Home["team"] }) {
  return (
    <section className="home-team enter" style={{ "--i": 4 } as CSSProperties} aria-label="Your team">
      <header className="home-team-head">
        <h2 className="home-h2">Your team</h2>
        <a className="home-team-all" href="#/agents">See the whole team →</a>
      </header>
      <div className="home-team-grid">
        {team.map((t) => (
          <Tile key={t.agent.key} href={`#/agents/t/${t.agent.key}`} name={t.agent.key} title={t.agent.name} face={<Face seed={t.agent.key} {...faceProps(t.face)} state={faceState(t.state)} size={40} label={t.agent.name} />}>
            {t.job}
            {STATE_WORDS[t.state] && <span className="home-team-state"> · {STATE_WORDS[t.state]}</span>}
          </Tile>
        ))}
        <Tile tone="ghost" href="#/agents/hire" name="hire" title="Hire a teammate" face={<span className="home-plus" aria-hidden>+</span>}>
          Security, repo upkeep, or describe your own.
        </Tile>
      </div>
    </section>
  );
}

/** Home's shape while its one read is on its way: the grid's blocks, never a spinner. */
function HomeSkeleton({ error, retry, painted, name }: { error: string; retry: () => void; painted?: HomePainted | undefined; name?: string | undefined }) {
  const first = name?.split(/\s+/)[0];
  const n = painted?.greeting.needs ?? 0;
  const hour = hourIn(undefined);
  const hello = painted ? `Good ${hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening"}${first ? `, ${first}` : ""}. ${needsLine(n)}`.trim() : "";
  return (
    <Page className="home" label="Home">
      <header className="home-head">
        {painted ? <h1>{hello}</h1> : (<><Bone w={180} h={14} /><Bone w="min(640px, 90%)" h={34} /></>)}
      </header>
      {error && (
        <Banner tone="danger" action={<Button size="sm" onClick={retry}>Retry</Button>}>
          Couldn't load Home: {error}
        </Banner>
      )}
      {painted && !error && <Banner>Showing what this device last saw, from {timeIn(undefined, new Date(painted.asOf))}. Updating…</Banner>}
      <div className="home-pair" aria-busy="true" aria-label="Loading">
        <Bone h={340} className="home-bone" />
        <div className="home-side">
          {painted?.today && painted.today.events.length > 0 ? <TodayCard view={{ events: painted.today.events, note: null, warn: false }} /> : <Bone h={190} className="home-bone" />}
          <Bone h={130} className="home-bone" />
        </div>
      </div>
      {painted && painted.team.length > 0 && <TeamRow team={painted.team} />}
    </Page>
  );
}
