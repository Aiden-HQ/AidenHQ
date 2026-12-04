// Home (#/): the board's front page. What needs the owner, answered in place (J/K, E, S); what the team did since he last
// looked; his world (who he waits on, today's calendar); the teammates with news. One read (GET /api/home), and a
// block with no source or no data is left out, never shown empty. #/approvals/<id> opens that card in the detail drawer.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { AnswerForm } from "./AnswerForm";
import { Explain } from "./Explain";
import { HttpStatusError, SignInRequired, api, type Session } from "./api";
import { ApprovalCard, BatchBar, Decide, TIER_WORDS } from "./ApprovalCard";
import { useLive } from "./events";
import { clearDelivered, hereId, pushSupported } from "./phone";
import { doneAction, formOnly, useNeedsKeys } from "./needs";
import { QUERIES, homeFrom, useQuery } from "./queries";
import { FirstLook, GetStartedCard, HomeAsk, Tips, useGetStarted } from "./GettingStarted";
import { Bone } from "./Skeleton";
import { chipOf } from "./own-tasks";
import type { About, Approval, Board, Card, FaceRef, Home, NeedRow, SinceItem, Waiting } from "./types";
import { Markdown } from "./markdown";
import { Banner, Button, DigestList, DigestRow, Face, Facts, Kbd, LinkButton, Monogram, Page, RowDrawer, SectionCard, Tag, Tags, TeammateChip, Tile, faceProps, safeHref } from "./ui";
import { SnoozeMenu } from "./components";

/** Home's Later: hides a row from Home until a day the owner picks. */
const HomeLater = (p: Omit<ComponentProps<typeof SnoozeMenu>, "label" | "head" | "title">) => <SnoozeMenu {...p} label="Later" head="Hide from Home until" title="Hide it from Home until a day you pick" />;
import { addDays, ago, clockOpts, sourceDate, todayIn, untilLabel, when } from "./util";
import "./home.css";

/** How long a handled row shows its receipt before it slides away (home.css `need-out`). */
const RECEIPT_MS = 1800;
type Toast = (text: string, action?: { label: string; run: () => void }) => void;
/** A row answered or decided on this visit: its receipt, and the row itself (kept on screen after a refetch drops it). */
type Receipt = { text: string; onUndo?: () => void; row: NeedRow };
/** A receipt's key and a row's snooze key (home.ts): an answer row's task and wait (a follow-up question on the same task is a new row), else the row's id. */
const rkey = (r: NeedRow) => (r.kind === "answer" ? `${r.id}:${r.waitSince}` : r.id);
/** What Later's toast says: "Hidden until tomorrow", else "Hidden until Fri" (untilLabel's words). */
const hiddenUntil = (today: string, date: string) => (date === addDays(today, 1) ? "Hidden until tomorrow" : `Hidden until ${untilLabel(today, date)}`);
/** What the detail drawer shows: a Needs row, a You're waiting on row (by its task's identifier), or a card that isn't in Needs (#/approvals/<id>). */
type Pane = { kind: "row"; id: string } | { kind: "waiting"; id: string } | { kind: "card"; id: string } | null;

/** The most rows Needs you and You're waiting on list (the newest); the rest is one click away in Tasks. */
const HOME_ROWS = 10;

const WORDS = ["Nothing", "One thing", "Two things", "Three things", "Four things", "Five things", "Six things", "Seven things", "Eight things", "Nine things", "Ten things"];
/** "Three things need you; the rest is handled." Empty when nothing does: Needs you only counts what teammates ask, so "nothing" would overclaim. */
function needsLine(n: number): string {
  if (!n) return "";
  return `${WORDS[n] ?? `${n} things`} need${n === 1 ? "s" : ""} you; the rest is handled.`;
}
const NOTIFY_KEY = "aidenhq.notify-ask";
const hourIn = (tz: string, d = new Date()) => Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: tz }).format(d));
const dayIn = (tz: string, d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
const timeIn = (tz: string, d: Date) => new Intl.DateTimeFormat(undefined, { ...clockOpts(), timeZone: tz }).format(d);
const face = (t: FaceRef, size: number, state = t.state) => <Face seed={t.key} {...faceProps(t.face)} state={state} size={size} label={t.name} />;
const chip = (t: FaceRef, size = 24, href?: string) => <TeammateChip agent={{ key: t.key, name: t.name, teammate: { job: t.job, face: t.face } }} state={t.state} size={size} href={href} />;
/** Where a person who waits on the owner wrote: "Slack", "Gmail", or just that they wait. */
const replyRole = (r: NonNullable<Extract<NeedRow, { kind: "open" }>["reply"]>) => (r.source === "slack" ? "Slack" : r.source === "gmail" ? "Gmail" : "Waiting for your reply");
/** "Overnight" when the window began before 06:00 today, "Since Tue" when before today, else "Since 2:20 PM". */
function sinceMeta(from: string, tz: string): string {
  const at = new Date(from);
  const today = dayIn(tz, new Date());
  if (dayIn(tz, at) < today) return Date.now() - at.getTime() < 36 * 3_600_000 ? "Overnight" : `Since ${at.toLocaleDateString(undefined, { weekday: "short", timeZone: tz })}`;
  return hourIn(tz, at) < 6 ? "Overnight" : `Since ${timeIn(tz, at)}`;
}

/** The owner's own tasks as Tasks counts them (mytasks.ts): today's, and the sizes of the Inbox and of This week. */
export type Day = { today: Card[]; triage: number; week: number; projects: Board["projects"]; /** Opens Tasks on Mine (the list these counts come from). */ open: () => void };

/** `front`: Home is the page in front, no overlay (a task, a run) over it: only then do its keys work. `day`: the owner's tasks
 * (Your day); `onDone` checks one off, as Tasks does. */
export function HomeView({ card, session, onSignIn, toast, mobile, timezone, front, day, onDone }: { card?: string; session: Session | null; go: (h: string) => void; onSignIn: () => void; toast: Toast; mobile: boolean; timezone: string; front: boolean; day?: Day; onDone?: (c: Card) => void }) {
  const q = useQuery(QUERIES.home, onSignIn);
  const setup = useGetStarted(onSignIn);
  const gs = setup.gs;
  const data = q.data;
  const reload = q.reload;
  const [pane, setPane] = useState<Pane>(null);
  const waitingOn = useWaitingOn(data?.world.waiting_on ?? null, timezone, toast, reload, pane?.kind === "waiting" ? pane.id : null, (id) => setPane({ kind: "waiting", id }));
  useLive(["home", "approvals"], reload, 15_000);
  // The visit's since window: the first answer's start, sent back by every refetch while Home is open.
  useEffect(() => () => void (homeFrom.value = undefined), []);
  // Home is open (or comes back to the front): what the phone showed is read, so its notifications and badge clear.
  useEffect(() => {
    if (!front) return;
    const clear = () => document.visibilityState === "visible" && void clearDelivered();
    clear();
    document.addEventListener("visibilitychange", clear);
    return () => document.removeEventListener("visibilitychange", clear);
  }, [front]);
  // A snapshot loaded before this visit (an earlier one's, pinned to its window) shows while this visit's own read runs; only
  // a read of this visit is pinned or marked seen.
  const fresh = !!data && !q.stale;
  useEffect(() => void (fresh && !homeFrom.value && (homeFrom.value = data.since_from)), [data, fresh]);
  // Answered and decided rows keep their receipt for this visit, even when a refetch still lists them: it is what marks the row
  // handled. The row shows the receipt briefly, then slides away (`leaving`); it is `gone` once the slide has ended.
  const [receipts, setReceipts] = useState<Map<string, Receipt>>(() => new Map());
  // A row's first outcome stands for the visit: Later (its own request in flight) can't replace a decision that just landed,
  // and its Undo can't claim to reverse one. Clearing a receipt (Undo) is still allowed.
  const receipt = useCallback((row: NeedRow, r: Omit<Receipt, "row"> | null) => setReceipts((m) => { const k = rkey(row); if (r && m.has(k)) return m; const n = new Map(m); if (r) n.set(k, { ...r, row }); else n.delete(k); return n; }), []);
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef(new Map<string, number>());
  useEffect(() => {
    const t = timers.current;
    const add = (k: string) => (s: ReadonlySet<string>) => new Set(s).add(k);
    for (const k of receipts.keys()) {
      if (t.has(k)) continue;
      t.set(k, window.setTimeout(() => setLeaving(add(k)), RECEIPT_MS));
    }
    // An undone receipt (cleared) never slides away.
    for (const [k, id] of t) if (!receipts.has(k)) (clearTimeout(id), t.delete(k), setLeaving((s) => new Set([...s].filter((x) => x !== k))), setGone((s) => new Set([...s].filter((x) => x !== k))));
  }, [receipts]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [batching, setBatching] = useState<"approve" | "reject" | null>(null);
  const [unbatched, setUnbatched] = useState<string[]>([]);
  // A row with a receipt stays for the visit after a refetch leaves it out (answered, decided), with its receipt (so its open
  // drawer keeps it); one row per task (its newest receipt), as rows are picked and opened by id.
  const rows = useMemo(() => {
    const needs = data?.needs ?? [];
    const kept = new Map<string, NeedRow>();
    for (const { row } of receipts.values()) if (!needs.some((n) => n.id === row.id)) kept.set(row.id, row);
    return [...needs, ...kept.values()];
  }, [data?.needs, receipts]);
  const everyLive = rows.filter((r) => !receipts.has(rkey(r)));
  // "View all N" expands the card in place (as Since's "All N" does), so every row the count includes is on this page: the
  // Tasks page filters tasks by lane or label, and an approval card has no task to filter to.
  const [all, setAll] = useState(false);
  // The card lists the newest SHOWN of them, plus a handled row until its receipt has slid away. Expanded, it lists every open row.
  const shown = useMemo(() => {
    const newest = [...rows].sort((a, b) => b.since.localeCompare(a.since));
    // The newest ten still open, so acting on a row brings the next up.
    const top = new Set(newest.filter((r) => !receipts.has(rkey(r))).slice(0, HOME_ROWS).map((r) => r.id));
    return newest.filter((r) => (all && !receipts.has(rkey(r))) || top.has(r.id) || (receipts.has(rkey(r)) && !gone.has(rkey(r))));
  }, [rows, receipts, gone, all]);
  const live = shown.filter((r) => !receipts.has(rkey(r)));

  // The cursor moves to a snapshot's as_of once it has been on screen (never on leaving): the visit's first snapshot, then
  // only one that shows something newer than the last mark. (A mark emits `home`, which refetches: marking every snapshot
  // would loop.)
  const seen = useRef<string | null>(null);
  // Since is the digest the cursor stands for: with one on the page, the mark waits until it has been in the viewport.
  const [sinceEl, setSinceEl] = useState<HTMLElement | null>(null);
  const [sinceInView, setSinceInView] = useState(false);
  useEffect(() => {
    setSinceInView(false);
    if (!sinceEl) return;
    const io = new IntersectionObserver((es) => setSinceInView(es.some((e) => e.isIntersecting)), { threshold: 0.25 });
    io.observe(sinceEl);
    return () => io.disconnect();
  }, [sinceEl]);
  // The drawer covers Home (a sheet on a phone, a scrim and the right side elsewhere): what is behind it hasn't been seen (a row's pane closes when the row leaves).
  const sheetOpen = !!pane && (pane.kind === "row" ? rows.some((r) => r.id === pane.id) : pane.kind === "waiting" ? waitingOn.rows.some((w) => w.identifier === pane.id) : true);
  const sinceReady = !data?.since || (sinceInView && !sheetOpen);
  // Only while Home is in front: a task or run drawer over it (full screen on a phone) hides the snapshot.
  useLayoutEffect(() => {
    if (!front || !data || seen.current === data.as_of || !data.since_complete || !fresh || !sinceReady) return;
    const last = seen.current;
    if (last && !data.since?.items.some((i) => i.at > last)) return;
    const asOf = data.as_of;
    const f = requestAnimationFrame(() => {
      if (document.visibilityState !== "visible" || seen.current === asOf) return;
      seen.current = asOf;
      // ignore: marking Home seen is best effort
      void api.homeSeen(asOf).catch(() => {});
    });
    return () => cancelAnimationFrame(f);
  }, [data?.as_of, fresh, front, sinceReady]);


  const fail = (e: unknown, what: string) => {
    if (e instanceof SignInRequired) return onSignIn();
    if (e instanceof HttpStatusError && e.status === 409) toast("Already answered, or the question changed");
    else toast(`Couldn't ${what}: ${(e as Error).message}`);
    void reload();
  };
  const answer = async (row: NeedRow & { kind: "answer" }, text: string) => {
    try {
      await api.answer(row.task.identifier, text, row.waitSince);
      receipt(row, { text: row.detail && text === row.options[0] ? `${row.teammate.name} is sending it` : row.options.includes(text) && text !== row.options[0] ? text : `Sent: ${text}` });
    } catch (e) {
      fail(e, "answer");
      // The form keeps what was typed for another try.
      throw e;
    }
  };
  const decided = (row: NeedRow, d: "approve" | "reject") => receipt(row, { text: d === "approve" ? "Approved" : "Rejected" });
  const snooze = async (row: NeedRow, date: string) => {
    const key = rkey(row);
    try {
      await api.homeSnooze(key, date);
      // Off the list with the next read, without a receipt; Undo lives on the toast. An older receipt for the task goes too, or it would keep the row.
      setReceipts((m) => new Map([...m].filter(([, r]) => r.row.id !== row.id)));
      setPane((p) => (p?.kind === "row" && p.id === row.id ? null : p));
      // #/approvals/<id> is that row's pane: with the row hidden the address would reopen it as a lone card, so clear it.
      if (card === row.id) location.replace("#/");
      toast(hiddenUntil(todayIn(timezone), date), {
        label: "Undo",
        run: () => void api.homeSnooze(key, null).then(() => reload(), (e) => fail(e, "undo")),
      });
      await reload();
    } catch (e) {
      fail(e, "snooze");
    }
  };
  const done = async (row: NeedRow) => {
    if (receipts.has(rkey(row))) return;
    const act = doneAction(row);
    if (!act) return setPane({ kind: "row", id: row.id });
    try {
      if (act === "approve" && row.kind === "approval") (await api.decide(row.card.id, row.card.digest, "approve"), decided(row, "approve"));
      else if (act === "close" && row.kind === "open") (await api.update(row.task.identifier, { status: "done" }), receipt(row, { text: "Marked done" }));
      // ignore: a failed answer was already said by fail()
      else if (typeof act === "object" && row.kind === "answer") await answer(row, act.answer).catch(() => {});
    } catch (e) {
      fail(e, "do that");
    }
  };
  const dismiss = async (row: NeedRow) => {
    if (receipts.has(rkey(row)) || row.kind !== "open") return;
    try {
      await api.update(row.task.identifier, { status: "cancelled" });
      receipt(row, { text: "Dismissed" });
    } catch (e) {
      fail(e, "dismiss");
    }
  };
  const keys = useNeedsKeys(live, { open: (id) => setPane({ kind: "row", id }), done: (r) => void done(r), snooze: (r) => void snooze(r, addDays(todayIn(timezone), 1)) }, front);

  // #/approvals/<id>: that row's pane, or the card read alone when it isn't in Needs (decided, or someone else's).
  const cardInNeeds = !!card && rows.some((r) => r.id === card);
  const fromAddress = useRef(false);
  useEffect(() => {
    if (!card) {
      // Back from the address to Home: the pane the address opened closes with it.
      if (fromAddress.current) (fromAddress.current = false, setPane(null));
      return;
    }
    if (!data) return;
    fromAddress.current = true;
    setPane(cardInNeeds ? { kind: "row", id: card } : { kind: "card", id: card });
    // When the address names a card, and when its row comes or goes (decided here or elsewhere), not on every refetch.
  }, [card, !!data, cardInNeeds]);
  const closePane = () => {
    setPane(null);
    if (card) location.replace("#/");
  };

  const [notify, setNotify] = useState(() => {
    try {
      return session?.account?.owner === true && pushSupported() && !hereId() && localStorage.getItem(NOTIFY_KEY) !== "no";
    } catch {
      return session?.account?.owner === true && pushSupported() && !hereId();
    }
  });
  const dismissNotify = () => {
    setNotify(false);
    try {
      localStorage.setItem(NOTIFY_KEY, "no");
    // ignore: no storage: the choice isn't kept
    } catch {}
  };

  const first = session?.account?.name?.split(/\s+/)[0];
  const h = hourIn(timezone);
  const hello = `Good ${h < 12 ? "morning" : h < 18 ? "afternoon" : "evening"}${first ? `, ${first}` : ""}. `;
  const now = new Date();
  const date = `${now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", timeZone: timezone })} · ${timeIn(timezone, now)}`;

  if (!data) return <HomeSkeleton error={q.error} retry={reload} />;
  const approvals = rows.filter((r): r is NeedRow & { kind: "approval" } => r.kind === "approval" && !receipts.has(rkey(r)));
  const chosen = approvals.filter((r) => picked.includes(r.id)).map((r) => r.card);
  const paneRow = pane?.kind === "row" ? rows.find((r) => r.id === pane.id) : undefined;
  const paneWaiting = pane?.kind === "waiting" ? waitingOn.rows.find((w) => w.identifier === pane.id) : undefined;
  const paneOpen = !!pane && (pane.kind === "row" ? !!paneRow : pane.kind === "waiting" ? !!paneWaiting : true);
  const projects = new Map((day?.projects ?? []).map((p) => [p.id, p.name]));
  const since = data.since && <SinceCard since={data.since} timezone={timezone} from={data.since_from} />;
  const sideShown = !!since;
  const waitingCard = waitingOn.card;
  const todayCard = data.world.today && data.world.today.events.length > 0 ? <TodayCard today={data.world.today} /> : null;
  // Needs you shows only while something is in it (or a receipt still showing); empty, the box is left out.
  const needsShown = shown.length > 0;
  // The rows still open here: an answered row leaves the count at once, before the kernel catches up.
  const n = everyLive.length;
  // A row opens in a right drawer over the page (a full-screen sheet on a phone): Home underneath keeps its layout.
  const detail = paneOpen && pane && (
    pane.kind === "row" && paneRow ? (
      <RowDetail key={`row:${pane.id}`} row={paneRow} timezone={timezone} projects={projects} onClose={closePane} answer={answer} decided={decided} snooze={snooze} done={done} dismiss={dismiss} receipt={receipts.get(rkey(paneRow))} />
    ) : pane.kind === "waiting" && paneWaiting ? (
      <WaitingDetail key={`waiting:${pane.id}`} w={paneWaiting} timezone={timezone} projects={projects} onClose={closePane} close={waitingOn.close} later={waitingOn.later} />
    ) : pane.kind === "card" ? (
      <RowDrawer key={`card:${pane.id}`} rowId={pane.id} onClose={closePane} head={<span className="home-drawer-who"><b>Card {pane.id}</b></span>}>
        <CardAlone id={pane.id} />
      </RowDrawer>
    ) : null
  );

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
      {unbatched.length > 0 && (
        <Banner tone="danger" action={<Button size="sm" variant="quiet" onClick={() => setUnbatched([])}>Dismiss</Button>}>
          Not decided: {unbatched.join("; ")}
        </Banner>
      )}
      {gs && <GetStartedCard gs={gs} reload={setup.reload} act={setup.act} onSignIn={onSignIn} />}
      {gs && gs.phase !== "hidden" && <HomeAsk secondary={gs.phase === "open"} onSignIn={onSignIn} />}
      {gs && <FirstLook gs={gs} reload={setup.reload} onSignIn={onSignIn} />}
      {day && onDone && <YourDay day={day} onDone={onDone} />}
      {/* Two rows of two equal halves on one grid: Needs you | You're waiting on, then Today | Since you last looked. A lone card takes its row. */}
      {(needsShown || waitingCard) && (
        <div className="home-pair">
          {needsShown && <div className="home-needs home-pair-cell enter" style={{ "--i": 3 } as CSSProperties}>
            <SectionCard
              title="Needs you"
              count={everyLive.length || undefined}
              flush
              action={
                <>
                  {!mobile && live.length > 0 && (
                    <span className="home-keys" aria-hidden>
                      <Kbd>J</Kbd><Kbd>K</Kbd> move <Kbd>E</Kbd> done <Kbd>S</Kbd> snooze
                    </span>
                  )}
                  {approvals.length > 1 && (
                    <Button size="sm" variant="quiet" aria-pressed={selecting} onClick={() => (setSelecting(!selecting), setPicked([]))}>
                      {selecting ? "Done selecting" : "Select"}
                    </Button>
                  )}
                  {everyLive.length > HOME_ROWS && (
                    <button type="button" className="link-btn home-all" aria-expanded={all} onClick={() => setAll(!all)}>
                      {all ? "Fewer" : `View all ${everyLive.length} →`}
                    </button>
                  )}
                </>
              }
            >
              <div className="ui-digest" role="listbox" aria-label="Needs you" aria-activedescendant={keys.at ? `need-${keys.at}` : undefined} tabIndex={-1}>
                {shown.map((r, i) => {
                  const person = r.kind === "open" ? r.reply?.person : null;
                  const who = person || r.teammate.name;
                  const role = r.kind === "open" && r.reply ? replyRole(r.reply) : r.teammate.job;
                  const pick = selecting && r.kind === "approval" && !receipts.has(rkey(r));
                  const mark = person ? <Monogram name={person} size={24} /> : face(r.teammate, 24, "needs");
                  return (
                    <div key={rkey(r)} id={`need-${r.id}`} className={leaving.has(rkey(r)) ? "need-out" : undefined} onAnimationEnd={leaving.has(rkey(r)) ? () => setGone((g) => new Set(g).add(rkey(r))) : undefined} role="option" aria-selected={keys.at === r.id} onClick={() => keys.setAt(r.id)}>
                      <DigestRow
                        d={{
                          id: r.id,
                          i,
                          // Picking cards for a batch: the box sits before the face, always shown (the buttons show only on hover).
                          face: pick ? <><label className="approval-pick home-pick" title="Select for a batch decision"><input type="checkbox" checked={picked.includes(r.id)} onChange={() => setPicked((p) => (p.includes(r.id) ? p.filter((x) => x !== r.id) : [...p, r.id]))} aria-label={`Select: ${r.question}`} /></label>{mark}</> : mark,
                          text: <><b>{who}</b> · {r.question}</>,
                          title: `${who} · ${role}: ${r.question}`,
                          meta: r.kind === "open" && r.reply ? `Waiting ${ago(r.since)}` : ago(r.since),
                          active: keys.at === r.id || (pane?.kind === "row" && pane.id === r.id),
                          onOpen: () => (keys.setAt(r.id), setPane({ kind: "row", id: r.id })),
                          receipt: receipts.get(rkey(r)) ?? null,
                          actions: <RowActions row={r} timezone={timezone} answer={answer} decided={decided} snooze={snooze} done={done} dismiss={dismiss} />,
                        }}
                      />
                    </div>
                  );
                })}
              </div>
              {selecting && chosen.length > 0 && (
                <BatchBar cards={chosen} busy={batching} setBusy={setBatching} hold={false} done={(failed) => (setUnbatched(failed.map((f) => f.why)), approvals.filter((r) => picked.includes(r.id) && !failed.some((f) => f.id === r.card.id)).forEach((r) => receipt(r, { text: "Decided" })), setPicked([]), void reload())} />
              )}
            </SectionCard>
          </div>}
          {waitingCard && <div className="home-pair-cell enter" style={{ "--i": 4 } as CSSProperties}>{waitingCard}</div>}
        </div>
      )}
      {(todayCard || sideShown) && (
        <div className="home-pair">
          {todayCard && <div className="home-pair-cell enter" style={{ "--i": 5 } as CSSProperties}>{todayCard}</div>}
          {sideShown && <div className="home-side home-pair-cell enter" style={{ "--i": 6 } as CSSProperties}>
            {since && <div ref={setSinceEl}>{since}</div>}
          </div>}
        </div>
      )}
      {gs && <Tips gs={gs} act={setup.act} />}
      <TeamRow team={data.team} />
      {detail}
    </Page>
  );
}

/** Today's tasks, checked off in place, beside what is new and what is upcoming; both tiles open Tasks. Left out when there is nothing. */
const DAY_ROWS = 6;
function YourDay({ day, onDone }: { day: Day; onDone: (c: Card) => void }) {
  if (!day.today.length && !day.triage && !day.week) return null;
  return (
    <section className="home-day enter" style={{ "--i": 3 } as CSSProperties} aria-label="Your day">
      <div className="home-day-tasks">
        <header className="home-day-head">
          <h2 className="home-h2">Your day</h2>
          <span className="home-sub">{day.today.length === 1 ? "1 task" : `${day.today.length} tasks`} for today</span>
          <a className="home-day-open" href="#/tasks" onClick={day.open}>Open Tasks →</a>
        </header>
        {day.today.slice(0, DAY_ROWS).map((c) => (
          <DayRow key={c.id} card={c} chip={chipOf(c, day.projects)} onDone={onDone} />
        ))}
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
function useCheckOff(card: Card, onDone: (c: Card) => void) {
  const [done, setDone] = useState(false);
  // The update runs even if the row has unmounted by then (a tab switch): only the strike-through is the row's.
  const check = () => {
    setDone(true);
    setTimeout(() => onDone(card), 320);
  };
  return { done, check };
}

const TaskCheck = ({ card, done, onCheck }: { card: Card; done: boolean; onCheck: () => void }) => (
  <button type="button" role="checkbox" aria-checked={done} aria-label={`Mark ${card.identifier} done`} className="home-chk" onClick={onCheck} />
);

function DayRow({ card, chip, onDone }: { card: Card; chip?: string; onDone: (c: Card) => void }) {
  const { done, check } = useCheckOff(card, onDone);
  return (
    <div className={`home-day-row${done ? " done" : ""}`}>
      <TaskCheck card={card} done={done} onCheck={check} />
      <a className="home-day-ttl" href={`#/t/${card.identifier}`} title={card.title}>{card.title}</a>
      {chip && <span className="home-day-chip">{chip}</span>}
      {card.carried ? <span className="home-day-when">Carried {card.carried}d</span> : null}
    </div>
  );
}

type Acts = { answer: (r: NeedRow & { kind: "answer" }, t: string) => Promise<void>; decided: (r: NeedRow, d: "approve" | "reject") => void; snooze: (r: NeedRow, date: string) => Promise<void>; done: (r: NeedRow) => Promise<void>; dismiss: (r: NeedRow) => Promise<void> };

/** A row's buttons: Approve and Reject, the first option (a one-question ask), or Done and Dismiss for a person waiting; Later hides it. Anything else is answered in the drawer the row opens. */
function RowActions({ row, timezone, answer, decided, snooze, done, dismiss }: { row: NeedRow; timezone: string } & Acts) {
  const [busy, setBusy] = useState(false);
  const run = (f: () => Promise<void>) => async () => {
    setBusy(true);
    // A failed answer was already said (a toast); the buttons come back for another try.
    // ignore: a failed answer was already said (a toast)
    await f().catch(() => {});
    setBusy(false);
  };
  const later = <HomeLater timezone={timezone} className="btn quiet sm press" disabled={busy} onPick={(d) => run(() => snooze(row, d))()} />;
  if (row.kind === "approval")
    return (
      <>
        <Decide a={row.card} size="sm" hold={busy} onBusy={setBusy} onDecided={(d) => decided(row, d)} />
        {later}
      </>
    );
  if (row.kind === "open")
    return (
      <>
        <Button size="sm" variant="primary" className="press" disabled={busy} onClick={run(() => done(row))}>Done</Button>
        {later}
        {row.reply && <Button size="sm" variant="quiet" className="press" disabled={busy} onClick={run(() => dismiss(row))}>Dismiss</Button>}
      </>
    );
  // Several questions, or one taking several options, are answered in the pane's form: an answer claims the whole wait.
  // The first option is the primary button, the others quiet ones; "Not now" is Later's job.
  const opts = formOnly(row) ? [] : row.options.filter((o) => !/^not now$/i.test(o)).slice(0, 3);
  return (
    <>
      {opts.map((o, i) => <Button key={o} size="sm" variant={i ? "quiet" : "primary"} className="press" disabled={busy} onClick={run(() => answer(row, o))}>{o}</Button>)}
      {later}
    </>
  );
}

type Fact = readonly [string, React.ReactNode] | false | null | undefined;

/** How long something has waited: "40m", "5h", "9d" (never a date, as `ago` gives past a week). */
const waited = (iso: string) => {
  const m = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000));
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
};
/** An http(s) address as a link that opens in a new tab, a date as a date; any other value as text. */
const value = (v: string) => (/^https?:\/\/\S+$/i.test(v) ? <a href={safeHref(v)} target="_blank" rel="noopener noreferrer">{v}</a> : (sourceDate(v) ?? v));
/** A task's board prefix (the part before the dash): Markdown links that board's references. */
const boardOf = (identifier: string) => identifier.replace(/-\d+$/, "");
const taskLink = (t: { identifier: string; title: string }) => <a href={`#/t/${t.identifier}`}><span className="home-ident">{t.identifier}</span> {t.title}</a>;

/** The details every row's task gives: where it came from (with a link to the original message when the source has one), when it
 * arrived and how long it has waited, the task and its parent, project, labels and who holds it. */
function taskFacts(a: About | undefined, o: { from: string | null; task: { identifier: string; title: string } | null; since: string; waitLabel: string; holder: string | null; projects: Map<string, string> }): Fact[] {
  const src = a?.source;
  const project = a?.project ? o.projects.get(a.project) : undefined;
  return [
    src ? ["Source", <>{src.type ?? "A message"}{src.url && <> · <a href={safeHref(src.url)} target="_blank" rel="noopener noreferrer">Open the original ↗</a></>}</>] : o.from ? ["Source", o.from] : null,
    ...(src?.fields ?? []).map(([k, v]): Fact => [k, value(v)]),
    ["Arrived", when(a?.created ?? o.since)],
    [o.waitLabel, waited(o.since)],
    o.task ? ["Task", taskLink(o.task)] : null,
    a?.parent ? ["Part of", taskLink(a.parent)] : null,
    project ? ["Project", project] : null,
    a?.labels.length ? ["Labels", <Tags>{a.labels.map((l) => <Tag key={l}>{l}</Tag>)}</Tags>] : null,
    o.holder ? ["Handled by", o.holder] : null,
  ];
}

/** The drawer's areas, top to bottom: the ask, every action, what it is about, its details. */
function DetailBody({ title, actions, children, facts }: { title: string; actions: React.ReactNode; children?: React.ReactNode; facts: Fact[] }) {
  return (
    <div className="home-detail">
      <h3 className="home-detail-title">{title}</h3>
      <div className="home-detail-actions">{actions}</div>
      {children && <section className="home-detail-content" aria-label="About this">{children}</section>}
      <section className="home-detail-facts" aria-label="Details">
        <h4 className="home-detail-h">Details</h4>
        <Facts items={facts} />
      </section>
    </div>
  );
}

/** A task's own words in the drawer: why it was filed and what to do (Intake's and the meeting notes' format), else its opening. */
function AboutText({ a, prefix }: { a?: About; prefix: string }) {
  if (!a || (!a.reason && !a.suggested && !a.body)) return null;
  return (
    <>
      {a.reason && <div className="home-detail-part"><h4 className="home-detail-h">Why</h4><p>{a.reason}</p></div>}
      {a.suggested && <div className="home-detail-part"><h4 className="home-detail-h">Suggested</h4><p>{a.suggested}</p></div>}
      {a.body && <div className="home-detail-part"><h4 className="home-detail-h">The task</h4><Markdown className="home-detail-md" text={a.body} prefix={prefix} /></div>}
    </>
  );
}

/** A Needs row in the drawer: who asks and since when, the ask, every action of its kind, the draft or the card, and the task's details. */
function RowDetail({ row, timezone, projects, onClose, receipt, ...acts }: { row: NeedRow; timezone: string; projects: Map<string, string>; onClose: () => void; receipt?: Receipt } & Acts) {
  const person = row.kind === "open" ? row.reply?.person : null;
  const reply = row.kind === "open" && row.reply ? row.reply : null;
  const [busy, setBusy] = useState(false);
  const run = (f: () => Promise<void>) => async () => {
    setBusy(true);
    // ignore: a failed action was already said by fail()
    await f().catch(() => {});
    setBusy(false);
  };
  const later = <HomeLater timezone={timezone} className="btn quiet" disabled={busy} onPick={(d) => run(() => acts.snooze(row, d))()} />;
  const age = row.kind === "answer" ? `Asked ${waited(row.since)} ago` : row.kind === "approval" ? `Filed ${waited(row.since)} ago` : reply ? `Waiting ${waited(row.since)}` : `Handed back ${waited(row.since)} ago`;
  const head = (
    <>
      {person ? <span className="ui-mate"><Monogram name={person} size={32} /><span className="ui-mate-text"><b>{person}</b> · {replyRole(reply!)}</span></span> : chip(row.teammate, 32, `#/team/${row.teammate.key}`)}
      <span className="home-drawer-age">{age}</span>
    </>
  );
  const actions = receipt ? (
    <p className="home-done" role="status">
      {receipt.text}
      {receipt.onUndo && <Button size="sm" variant="quiet" onClick={receipt.onUndo}>Undo</Button>}
    </p>
  ) : row.kind === "answer" ? (
    <div className="home-detail-answer">
      <AnswerForm key={row.waitSince} questions={row.questions.length ? row.questions : [{ question: row.question, options: row.options }]} askedAbove onAnswer={(t) => (setBusy(true), acts.answer(row, t).finally(() => setBusy(false)))} />
      {later}
    </div>
  ) : row.kind === "approval" ? (
    <>
      {row.card.state === "pending" && <Decide a={row.card} hold={busy} onBusy={setBusy} onDecided={(d) => acts.decided(row, d)} />}
      {later}
    </>
  ) : (
    <>
      <Button variant="primary" disabled={busy} onClick={run(() => acts.done(row))}>Done</Button>
      {later}
      {reply && <Button variant="quiet" disabled={busy} title="Close it as cancelled: it stays in history" onClick={run(() => acts.dismiss(row))}>Dismiss</Button>}
    </>
  );
  const facts = taskFacts(row.about, {
    from: row.kind === "approval" ? `${row.teammate.name}'s approval card` : `${row.teammate.name}, your teammate`,
    task: row.task,
    since: row.since,
    waitLabel: row.kind === "answer" ? "Asked" : "Waiting",
    holder: row.about?.holder ?? null,
    projects,
  });
  if (row.kind === "approval") {
    const c = row.card;
    facts.push(
      // A card on a task Home doesn't list (closed, or not the owner's) still opens its chat.
      !row.task ? ["Chat", <a href={`#/t/${c.identifier}`}><span className="home-ident">{c.identifier}</span> Open the chat</a>] : null,
      ["Reads", c.reads],
      ["Cost", c.cost],
      ["Who decides", <>{TIER_WORDS[c.tier] ?? `Tier ${c.tier}`}{c.reason && <span className="home-muted"> ({c.reason})</span>}</>],
      ["Card", c.id],
    );
  }
  return (
    <RowDrawer rowId={row.id} onClose={onClose} head={head} foot={row.task && <a className="home-drawer-open" href={`#/t/${row.task.identifier}`}>Open task <span aria-hidden>→</span></a>}>
      <DetailBody title={row.kind === "open" && reply ? (row.task.title || row.question) : row.question} actions={actions} facts={facts}>
        {row.kind === "answer" && row.detail && (
          <div className="home-detail-part">
            <h4 className="home-detail-h">Draft</h4>
            <blockquote className="home-draft">{row.detail}</blockquote>
          </div>
        )}
        {row.kind === "approval" && (
          <>
            <div className="home-detail-part"><h4 className="home-detail-h">What changes</h4><pre className="home-pre">{row.card.changes}</pre></div>
            {row.card.review && <div className="home-detail-part"><h4 className="home-detail-h">Reviewer's note</h4><p className="home-pre-line">{row.card.review}</p></div>}
            {row.card.details && <div className="home-detail-part"><h4 className="home-detail-h">The exact request</h4><pre className="home-pre">{row.card.details}</pre></div>}
            {row.card.replaced && <p className="home-muted">This replaces an earlier request in this chat.</p>}
            <ExplainCard id={row.card.id} />
          </>
        )}
        {row.kind !== "approval" && <AboutText a={row.about} prefix={boardOf(row.task.identifier)} />}
      </DetailBody>
    </RowDrawer>
  );
}

/** "Explain: who decides this, and why", as the approval card has it. */
function ExplainCard({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="home-detail-part">
      <button type="button" className="link-btn small home-explain" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide the explanation" : "Explain: who decides this, and why"}</button>
      {open && <Explain id={id} />}
    </div>
  );
}

/** A You're waiting on row in the drawer: what is owed, Done, Later and Dismiss, its task's details. */
function WaitingDetail({ w, timezone, projects, onClose, close, later }: { w: Waiting; timezone: string; projects: Map<string, string>; onClose: () => void; close: (id: string, status: "done" | "cancelled") => void; later: (w: Waiting, date: string) => void }) {
  const head = (
    <>
      <span className="ui-mate"><Monogram name={w.title} size={32} /><span className="ui-mate-text"><b>You're waiting on</b></span></span>
      <span className="home-drawer-age">{`Open ${w.age_days}d`}{w.quiet_days >= 1 ? ` · ${w.quiet_days}d quiet` : ""}</span>
    </>
  );
  // Each action closes the drawer: the row leaves the card at once (and comes back with an error if refused).
  const act = (f: () => void) => () => (f(), onClose());
  return (
    <RowDrawer rowId={w.identifier} onClose={onClose} head={head} foot={<a className="home-drawer-open" href={`#/t/${w.identifier}`}>Open task <span aria-hidden>→</span></a>}>
      <DetailBody
        title={w.title}
        actions={
          <>
            <Button variant="primary" title="It arrived: close it" onClick={act(() => close(w.identifier, "done"))}>Done</Button>
            <HomeLater timezone={timezone} className="btn quiet" onPick={(d) => act(() => later(w, d))()} />
            <Button variant="quiet" title="No longer waiting on it: cancel the task" onClick={act(() => close(w.identifier, "cancelled"))}>Dismiss</Button>
          </>
        }
        facts={taskFacts(w.about, { from: null, task: { identifier: w.identifier, title: w.title }, since: w.about?.created ?? new Date(Date.now() - w.age_days * 86_400_000).toISOString(), waitLabel: "Waiting", holder: w.about?.holder ?? null, projects })}
      >
        <AboutText a={w.about} prefix={boardOf(w.identifier)} />
      </DetailBody>
    </RowDrawer>
  );
}

/** A card not in Needs (#/approvals/<id>): read alone, whatever its age, with its outcome. */
function CardAlone({ id }: { id: string }) {
  const [a, setA] = useState<Approval | null | undefined>(undefined);
  const [error, setError] = useState("");
  const load = useCallback(() => api.approval(id).then((r) => (setA(r.approval), setError("")), (e: Error & { status?: number }) => (e.status === 404 ? setA(null) : setError(e.message))), [id]);
  useLive(["approvals"], load, 15_000);
  if (error) return <p className="alert">{error}</p>;
  if (a === undefined) return <Bone h={120} />;
  if (a === null) return <p className="home-clear">There is no card {id}.</p>;
  return (
    <ul className="approval-list">
      <ApprovalCard a={a} open={(ref) => (location.hash = `#/t/${ref}`)} unfold />
    </ul>
  );
}

/** One-tap Reopen on a task an agent closed for the owner on evidence: the row turns into a receipt, or says why it failed. */
function useReopen() {
  const [done, setDone] = useState<Record<string, string>>({});
  const reopen = (task: string) =>
    void api.update(task, { status: "todo" }).then(
      () => setDone((d) => ({ ...d, [task]: `${task} reopened` })),
      (e) => setDone((d) => ({ ...d, [task]: `Couldn't reopen ${task}: ${(e as Error).message}` })),
    );
  return (i: SinceItem) =>
    i.reopen && i.task
      ? { actions: <Button variant="quiet" size="sm" onClick={() => reopen(i.task!)}>Reopen</Button>, receipt: done[i.task] ? { text: done[i.task]! } : null }
      : {};
}

/** The top of what changed, grouped by teammate; "All N" opens every item in place, under the card. */
function SinceCard({ since, timezone, from }: { since: NonNullable<Home["since"]>; timezone: string; from: string }) {
  const [all, setAll] = useState(false);
  const reopen = useReopen();
  return (
    <SectionCard
      title="Since you last looked"
      meta={sinceMeta(from, timezone)}
      flush
      action={since.total > Math.min(3, since.groups.length) ? <button type="button" className="link-btn home-all" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Fewer" : `All ${since.total} →`}</button> : undefined}
    >
      {all ? <SinceAll items={since.items} total={since.total} reopen={reopen} /> : <DigestList items={since.groups.map((g) => ({ id: g.teammate.key, face: face(g.teammate, 26, "idle"), text: g.count > 1 ? <>{g.latest.text} <span className="home-more">+{g.count - 1} more</span></> : g.latest.text, title: g.latest.text, open: g.latest.task ? `#/t/${g.latest.task}` : undefined, ...reopen(g.latest) }))} limit={3} />}
    </SectionCard>
  );
}

/** Every Since item the read carries (the newest 200), grouped by teammate, newest first. */
function SinceAll({ items, total, reopen }: { items: SinceItem[]; total: number; reopen: ReturnType<typeof useReopen> }) {
  const groups = useMemo(() => {
    const by = new Map<string, SinceItem[]>();
    for (const i of items) by.set(i.teammate.key, [...(by.get(i.teammate.key) ?? []), i]);
    return [...by.values()];
  }, [items]);
  return (
    <div className="home-since-all">
      {items.length < total && <p className="home-sub">Showing the newest {items.length} of {total}</p>}
      {groups.map((g) => (
        <section key={g[0]!.teammate.key}>
          {chip(g[0]!.teammate, 24, `#/team/${g[0]!.teammate.key}`)}
          <DigestList items={g.map((i, n) => ({ id: `${i.at}-${n}`, text: i.text, title: i.text, meta: ago(i.at), open: i.task ? `#/t/${i.task}` : undefined, ...reopen(i) }))} limit={g.length} />
        </section>
      ))}
    </div>
  );
}

/** You're waiting on: the owner's open waiting-on tasks as a card (null when there are none), closed or snoozed in place. */
function useWaitingOn(waitingOn: Home["world"]["waiting_on"], timezone: string, toast: Toast, reload: () => Promise<void>, opened: string | null, open: (identifier: string) => void) {
  // Rows the owner closed here: hidden at once, back with the error if the close is refused.
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const forget = (id: string) => setClosed((s) => (s.delete(id), new Set(s)));
  // The row hides at once; the read after the close is the truth, so the entry is dropped then (a task reopened later
  // shows again), and a refused close brings the row back with the error.
  const close = (id: string, status: "done" | "cancelled") => {
    setError("");
    setClosed((s) => new Set(s).add(id));
    api.update(id, { status }).then(
      () => reload().then(() => forget(id)),
      (e) => (forget(id), setError(`Couldn't close ${id}: ${(e as Error).message}`)),
    );
  };
  // Later: off Home until 08:00 on the day picked, as Needs you's is (keyed by the task's id); its task keeps its date and bucket.
  const later = (w: Waiting, date: string) => {
    setError("");
    setClosed((s) => new Set(s).add(w.identifier));
    api.homeSnooze(w.id, date).then(
      () => {
        // The same toast as Needs you's: the row is gone at once, and Undo brings it back. A failure goes to the page's
        // toast, never the card's banner: hiding the last row leaves no card to show a banner in.
        toast(hiddenUntil(todayIn(timezone), date), {
          label: "Undo",
          run: () => void api.homeSnooze(w.id, null).then(() => reload(), (e) => toast(`Couldn't undo hiding ${w.identifier}: ${(e as Error).message}`)),
        });
        return reload().then(() => forget(w.identifier));
      },
      (e) => (forget(w.identifier), toast(`Couldn't hide ${w.identifier}: ${(e as Error).message}`)),
    );
  };
  const waiting = (waitingOn?.filter((w) => !closed.has(w.identifier)) ?? []).sort((x, y) => x.age_days - y.age_days);
  const card = waiting.length > 0 && (
    <SectionCard title="You're waiting on" meta={`${waiting.length} open`} action={waiting.length > HOME_ROWS ? <a className="home-all" href="#/tasks?show=waiting">View all {waiting.length} →</a> : undefined} flush>
      {error && <Banner tone="danger">{error}</Banner>}
      <DigestList
        items={waiting.map((w) => ({
          id: w.identifier,
          face: <Monogram name={w.title} size={24} />,
          text: w.title,
          title: w.title,
          meta: w.quiet_days >= 3 ? `${w.quiet_days}d quiet` : `${w.age_days}d`,
          onOpen: () => open(w.identifier),
          active: opened === w.identifier,
          actions: (
            <>
              <Button size="sm" variant="primary" title="It arrived: close it" onClick={() => close(w.identifier, "done")}>Done</Button>
              <HomeLater timezone={timezone} className="btn quiet sm press" onPick={(d) => void later(w, d)} />
              <Button size="sm" variant="quiet" title="No longer waiting on it: cancel the task" onClick={() => close(w.identifier, "cancelled")}>Dismiss</Button>
            </>
          ),
        }))}
        limit={HOME_ROWS}
      />
    </SectionCard>
  );
  return { card, rows: waiting, close, later };
}

/** Today's calendar: each event opens its meeting (the video call, else the calendar page) in a new tab. */
function TodayCard({ today }: { today: NonNullable<Home["world"]["today"]> }) {
  return (
    <SectionCard title="Today" meta={`${today.events.length} event${today.events.length === 1 ? "" : "s"}`} flush>
      <DigestList
        items={today.events.map((e) => ({ id: e.id, face: <span className="home-time">{e.all_day ? "All day" : timeIn(today.timezone, new Date(e.start))}</span>, text: e.title, external: e.url, link: e.prep ? { label: "Prep ready", href: `#/t/${e.prep}` } : undefined }))}
        limit={today.events.length}
      />
    </SectionCard>
  );
}

/** The whole team (those with news first), then Hire a teammate (#/team/hire). "Nothing new" is said once, in the header. */
function TeamRow({ team }: { team: Home["team"] }) {
  const news = (line: string) => line !== "" && line !== "Nothing new";
  const quiet = !team.some((t) => news(t.line));
  return (
    <section className="home-team enter" style={{ "--i": 4 } as CSSProperties} aria-label="Your team">
      <header className="home-team-head">
        <h2 className="home-h2">Your team</h2>
        {quiet && team.every((t) => t.line === "Nothing new") && <span className="home-sub">Nothing new from anyone yet.</span>}
        <a className="home-team-all" href="#/team">See the whole team →</a>
      </header>
      <div className="home-team-grid">
        {team.map((t) => (
          <Tile key={t.teammate.key} href={`#/team/${t.teammate.key}`} name={t.teammate.key} title={`${t.teammate.name} · ${t.teammate.job}`} face={face(t.teammate, 40)}>
            {news(t.line) ? t.line : undefined}
          </Tile>
        ))}
        <Tile tone="ghost" href="#/team/hire" name="hire" title="Hire a teammate" face={<span className="home-plus" aria-hidden>+</span>}>
          Security, repo upkeep, or describe your own.
        </Tile>
      </div>
    </section>
  );
}

/** Home's shape while its one read is on its way: the grid's blocks, never a spinner. */
function HomeSkeleton({ error, retry }: { error: string; retry: () => void }) {
  return (
    <Page className="home" label="Home">
      <header className="home-head">
        <Bone w={180} h={14} />
        <Bone w="min(640px, 90%)" h={34} />
      </header>
      {error && (
        <Banner tone="danger" action={<Button size="sm" onClick={retry}>Retry</Button>}>
          Couldn't load Home: {error}
        </Banner>
      )}
      <div className="home-pair" aria-busy="true" aria-label="Loading">
        <Bone h={340} className="home-bone" />
        <div className="home-side">
          <Bone h={190} className="home-bone" />
          <Bone h={130} className="home-bone" />
        </div>
      </div>
    </Page>
  );
}
