// An agent's page (#/agents/all/<key>/<tab>): who it is and what it is doing, what waits on you, its tasks, what happened
// (Activity), its handbook and its settings. Every edit here is a setting saved at once, with "Saved · Undo". A teammate also has
// a Chat tab, at its own address (#/agents/t/<key>[/c/<chat>]), so a link to its chat opens this page on it.
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentActivity } from "./AgentActivity";
import { AgentChatTab, ChatCard, ChatSide } from "./AgentChat";
import { AgentHandbook } from "./AgentHandbook";
import { AgentSettings } from "./AgentSettings";
import { NEEDS_YOU, WORK_STATE } from "../../sdk/src/state-names";
import type { ChatHead } from "./ChatPane";
import { usdFine as usd } from "./format";
import { agentChange, agentRev, agentsApi, takesChat, teammateOf, type AgentPage as AgentView, type BehindRow, type Scorecard } from "./kernel-agents";
import type { NeedRow } from "./kernel-home";
import { SavedReceipt, useLiveSave } from "./live-save";
import { needHref, needText } from "./needs";
import { QUERIES, agentPageQuery, chatsQuery, scorecardQuery } from "./queries";
import { go } from "./route";
import { useQuery } from "./cache";
import { SkeletonLines } from "./Skeleton";
import { agentOfPage } from "./Shell";
import { ago, stamp, stampOpts, errText } from "./util";
import { TASK_TONE, TASK_WORD } from "./own-tasks";
import { Icon } from "./ui/icons";
import { Dialog } from "./ui/Dialog";
import { Button, EmptyState, Face, LinkButton, ListRow, ListRows, Menu, PageHeader, Section, StatBlock, StatusDot, Tabs, hueClass, faceProps, faceStateOf } from "./ui";
import "./settings.css";
import "./agent-page.css";
import "./agent-work.css";

export type AgentTab = "chat" | "overview" | "activity" | "handbook" | "settings";
const TABS: [AgentTab, string][] = [["overview", "Overview"], ["activity", "Activity"], ["handbook", "Handbook"], ["settings", "Settings"]];
const CHAT_TAB: [AgentTab, string] = ["chat", "Chat"];
const tabHref = (key: string, t: AgentTab) => (t === "chat" ? `#/agents/t/${key}` : `#/agents/all/${key}${t === "overview" ? "" : `/${t}`}`);

export function AgentPage({ agentKey, tab, chat, text, onSearch }: { agentKey: string; tab: AgentTab; /** The Chat tab's other chat (`/c/<chat>` or `new`) and its composer prefill. */ chat?: string; text?: string; /** Set on a phone: a chat is then the whole screen under one header, which has search too. */ onSearch?: () => void }) {
  const q = useQuery(agentPageQuery(agentKey));
  const page = q.data ?? null;
  const error = q.error;
  const load = q.reload;
  const [note, setNote] = useState("");
  // The phone's "All chats" sheet; picking one closes it.
  const [sheet, setSheet] = useState(false);
  useEffect(() => setSheet(false), [chat, tab]);
  const roster = useQuery(QUERIES.roster);
  const pages = useQuery(QUERIES.pages).data?.pages;
  // Aiden's first chat is one column with one header: the tabs and the side column come with a second chat.
  const chats = useQuery(chatsQuery(agentKey));
  const mayBeFirst = agentKey === "chief-of-staff" && tab === "chat";
  // Held while its first message is being sent: the list may name the new chat before the page opens it, and a second layout would drop the composer.
  const begun = useRef(false);
  begun.current = mayBeFirst && !chat && (begun.current || chats.data?.rows.length === 0);
  const first = begun.current || (mayBeFirst && !!chats.data && !chats.data.more && chats.data.rows.length <= 1 && chats.data.rows.every((r) => r.task.id === chat));
  // One reload for what this page and the roster behind the sidebar show, after a save or an event.
  const reload = useCallback(() => Promise.all([load(), roster.reload()]), [load, roster.reload]);
  const live = useLiveSave(reload);
  // An agent that takes no chat has no Chat tab: its page opens on Overview.
  const noChat = tab === "chat" && page !== null && !takesChat(page.profile);
  useEffect(() => {
    if (noChat) location.replace(`#/agents/all/${agentKey}`);
  }, [noChat, agentKey]);
  if (!page || (mayBeFirst && !chats.data && !chats.error))
    return (
      <main className="page wide agp" aria-busy={!error}>
        {error ? <EmptyState action={<a className="btn" href="#/agents">Back to your team</a>}>{/not found|no such/i.test(error) ? `No agent called ${agentKey}.` : `Couldn't load this agent: ${error}`}</EmptyState> : <SkeletonLines lines={6} />}
      </main>
    );
  const p = page.profile;
  const chatTab = takesChat(p);
  // The pages that set up or report on this agent: they open from here.
  const own = (pages ?? []).filter((x) => x.ready && agentOfPage(x, roster.data?.roster ?? [])?.key === p.key);
  const ownName = (x: { title: string }) => (x.title === p.name ? `${p.name}'s page` : x.title);
  const paused = p.state === "paused";
  // The board's needs, so a card on a chat or someone else's task has a row here too. A task it names is not listed again below.
  const needs = page.needs.rows;
  const needTotal = page.needs.total;
  const neededTasks = new Set(needs.flatMap((n) => (n.task ? [n.task.id] : [])));
  const tasks = page.tasks.filter((t) => !neededTasks.has(t.task.id));
  const open = tasks.filter((t) => t.status === "open");
  // A task waiting on another agent is not the owner's need, but it stays on the page.
  const waiting = tasks.filter((t) => t.status === "waiting_owner");
  const finished = tasks.filter((t) => t.status === "done" || t.status === "cancelled");
  const status =
    paused ? <StatusDot tone="idle">{WORK_STATE.paused}</StatusDot>
    : needTotal ? <StatusDot tone="needs">{NEEDS_YOU}</StatusDot>
    : p.state === "working" ? <><StatusDot tone="hue">{WORK_STATE.working}</StatusDot>{p.now[0] && <span className="agp-ctx">on <a href={`#/t/${p.now[0].id}`} title={p.now[0].title}>{p.now[0].identifier} {p.now[0].title}</a></span>}</>
    : p.state === "failing" ? <><StatusDot tone="failed">{WORK_STATE.failed}</StatusDot>{p.stateNote && <span className="agp-ctx">{p.stateNote}</span>}</>
    : <><StatusDot tone="idle">{WORK_STATE.ready}</StatusDot>{p.lastRunAt && <span className="agp-ctx">last ran {ago(p.lastRunAt)}</span>}</>;
  const pause = () => void live.save([agentChange(p.id, "enabled", paused, agentRev(page, "enabled"))]).catch(live.fail);
  // Pause and stop now: the pause is a save on what this page showed (Undo resumes), then every running attempt stops.
  const stop = async () => {
    const base = agentRev(page, "enabled");
    try {
      const r = await agentsApi.stop(agentKey, base);
      live.adopt(r.revision);
      setNote(r.stopped ? `${r.stopped === 1 ? "One running task was" : `${r.stopped} running tasks were`} stopped.` : "Nothing was running.");
      await reload();
    } catch (e) {
      live.fail(e);
    }
  };
  const menu = [{ label: paused ? `Resume ${p.name}` : `Pause ${p.name}`, onSelect: () => void pause() }, ...(paused ? [] : [{ label: `Pause and stop ${p.name} now`, onSelect: () => void stop() }])];
  const saved = <div className="agp-saved"><SavedReceipt live={live} />{note && live.receipt && <span className="agp-note" role="status"> {note}</span>}</div>;
  const tabItems = TABS.map(([t, label]) => ({ label, onSelect: () => go(tabHref(p.key, t)) }));
  const newChat = { label: "New chat", onSelect: () => go(tabHref(p.key, "chat")) };
  if (onSearch && tab === "chat" && chatTab) {
    // A chat says which it is where the job stands, and Back returns to a new one.
    const header: ChatHead = (c) => (
      <header className="phone-head">
        <a className="icon-btn" href={chat ? tabHref(p.key, "chat") : "#/agents"} aria-label={chat ? "Back to a new chat" : "Back to your team"}><Icon name="back" size={22} /></a>
        <Face seed={p.key} {...faceProps(teammateOf(p)?.face)} state={faceStateOf(p)} size={36} label={p.name} />
        <span className="phone-head-who">
          <h1>{p.name}</h1>
          <span>{[paused ? WORK_STATE.paused : null, (chat && c.title) || teammateOf(p)?.job].filter(Boolean).join(" · ")}</span>
        </span>
        <button type="button" className="icon-btn" onClick={onSearch} aria-label="Search and jump"><Icon name="search" size={20} /></button>
        <Menu label={`More for ${p.name}`} items={[...tabItems, ...own.map((x) => ({ label: ownName(x), onSelect: () => go(`#/agents/m/${x.id}`) })), { label: "All chats", onSelect: () => setSheet(true) }, newChat, ...c.items, ...menu]} />
      </header>
    );
    return (
      <main className={`page wide agp phone-chat${first ? " first-chat" : ""} ${hueClass(p.name)}`}>
        {saved}
        <ChatCard key={text ?? ""} a={p} chat={chat} text={text} header={header} />
        <Dialog open={sheet} onClose={() => setSheet(false)} title={`Chats and reach of ${p.name}`}>
          {/* A link picked in here closes it, the current chat's too. */}
          <div className="phone-chats" onClick={(e) => e.target instanceof Element && e.target.closest("a") && setSheet(false)}><ChatSide a={p} current={chat} /></div>
        </Dialog>
      </main>
    );
  }
  if (first)
    return (
      <main className={`page wide agp first-chat ${hueClass(p.name)}`}>
        <header className="first-head">
          <Face seed={p.key} {...faceProps(teammateOf(p)?.face)} state={faceStateOf(p)} size={40} label={p.name} />
          <h1>{p.name}</h1>
          <span className="muted">{paused ? "Paused" : teammateOf(p)?.job}</span>
          <Menu label={`More for ${p.name}`} items={[newChat, ...tabItems, ...menu]} />
        </header>
        {saved}
        <ChatCard key={text ?? ""} a={p} chat={chat} text={text} />
      </main>
    );
  return (
    <main className={`page wide agp ${hueClass(p.name)}`}>
      <PageHeader
        crumb={<><a href="#/agents">Your team</a> / {p.name}</>}
        face={<Face seed={p.key} {...faceProps(teammateOf(p)?.face)} state={faceStateOf(p)} size={44} label={p.name} />}
        title={p.name}
        sub={teammateOf(p)?.job}
        status={status}
        actions={
          <>
            {own.map((x) => <LinkButton key={x.id} size="sm" href={`#/agents/m/${x.id}`}>{ownName(x)}</LinkButton>)}
            <Menu label={`More for ${p.name}`} items={menu} />
          </>
        }
      />
      {saved}
      <Tabs label={`${p.name} sections`} tabs={chatTab ? [CHAT_TAB, ...TABS] : TABS} value={tab} href={(t) => tabHref(agentKey, t)} />
      {tab === "chat" && chatTab && <AgentChatTab a={p} chat={chat} text={text} />}
      {tab === "overview" && (
        <div className="agp-grid">
        <div className="agp-main">
          {page.behind.length > 0 && <Behind rows={page.behind} onDone={reload} />}
          {needs.length > 0 && <Section title="Needs you" count={needTotal}><NeedRows rows={needs} /></Section>}
          {open.length > 0 && <Section title="Open tasks" count={open.length}><Rows rows={open} /></Section>}
          {waiting.length > 0 && <Section title="Also needs you" count={waiting.length}><Rows rows={waiting} /></Section>}
          <Section title="Finished tasks" count={finished.length || undefined}>
            {finished.length ? <Rows rows={finished} /> : <EmptyState>{needTotal + open.length + waiting.length ? "No finished tasks yet." : `No tasks yet. Give ${p.name} something to do and it shows up here.`}</EmptyState>}
          </Section>
        </div>
        <Week agentKey={agentKey} />
        </div>
      )}
      {tab === "activity" && <AgentActivity page={page} />}
      {tab === "handbook" && <AgentHandbook page={page} live={live} />}
      {tab === "settings" && <AgentSettings page={page} live={live} reload={reload} />}
    </main>
  );
}

const Rows = ({ rows }: { rows: AgentView["tasks"] }) => (
  <ListRows>
    {rows.map((r) => <ListRow key={r.task.id} href={`#/t/${r.task.id}`} status={<StatusDot tone={TASK_TONE[r.status]}>{TASK_WORD[r.status]}</StatusDot>} title={r.task.title} tip={`${r.task.identifier} · ${r.task.title}`} time={ago(r.updatedAt)} timeTitle={stamp(r.updatedAt)} />)}
  </ListRows>
);

const NEED_WORD: Record<NeedRow["kind"], string> = { approval: "Approval", answer: "Answer", question: "Answer", open: NEEDS_YOU, failed: "Failed", stopped: "Failed", delivery: "Delivery" };
const NEED_TONE: Record<NeedRow["kind"], "needs" | "failed"> = { approval: "needs", answer: "needs", question: "needs", open: "needs", failed: "failed", stopped: "failed", delivery: "needs" };

const NeedRows = ({ rows }: { rows: NeedRow[] }) => (
  <ListRows>
    {rows.map((r) => (
      <ListRow key={`${r.kind}:${r.id}`} href={needHref(r)} status={<StatusDot tone={NEED_TONE[r.kind]}>{NEED_WORD[r.kind]}</StatusDot>} title={needText(r)} tip={`${needText(r)} · ${r.agent?.name ?? "An agent"} · ${r.why}`} id={r.task?.identifier} time={ago(r.since)} timeTitle={new Date(r.since).toLocaleString(undefined, stampOpts())} />
    ))}
  </ListRows>
);

/** Subscriptions of this agent that fell behind the log's retention: Resync starts each again from now. */
function Behind({ rows, onDone }: { rows: BehindRow[]; onDone: () => unknown }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const resync = async (b: BehindRow) => {
    setBusy(b.id);
    setError("");
    try {
      await agentsApi.resync(b.id);
      await onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section title="Behind">
      {rows.map((b) => (
        <div key={b.id} className="attn-behind">
          <StatusDot tone="needs">Behind</StatusDot>
          <span>It fell behind on {b.kinds.join(", ") || "what it listens for"}{b.sources.length ? ` from ${b.sources.join(", ")}` : ""}. Resync starts it again from now.</span>
          <Button size="sm" disabled={busy === b.id} onClick={() => void resync(b)}>{busy === b.id ? "Resyncing…" : "Resync"}</Button>
        </div>
      ))}
      {error && <p className="agp-note" role="alert">{error}</p>}
    </Section>
  );
}

/** The week at a glance: tasks done and cost per day, and the counts worth a look. Diagnostics, not a ranking. */
function Week({ agentKey }: { agentKey: string }) {
  const { data: s, error } = useQuery(scorecardQuery(agentKey));
  const info = "Diagnostics, not a ranking: agents do different work.";
  if (!s) return <Section title="This week" info={info} className="agp-rail">{error ? <EmptyState>Couldn't load this week's numbers.</EmptyState> : <SkeletonLines lines={5} />}</Section>;
  const day = (d: string) => new Date(`${d}T12:00:00`);
  const bars = (f: (d: Scorecard["daily"][number]) => number, say: (n: number) => string) =>
    s.daily.map((d) => ({ label: day(d.day).toLocaleDateString(undefined, { weekday: "narrow" }), value: f(d), title: `${day(d.day).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}: ${say(f(d))}` }));
  return (
    <Section title="This week" info={info} className="agp-rail">
      <div className="agp-week">
        <StatBlock label="Tasks done" value={s.done.count} sub={`${s.done.prior} the week before`} bars={bars((d) => d.done, (n) => `${n} done`)} />
        <StatBlock
          label="Cost"
          value={usd(s.cost.usd)}
          sub={`${s.cost.perDone !== null ? `${usd(s.cost.perDone)} per finished task` : "No finished tasks"}${!s.cost.billed ? ", some calls unbilled" : ""}`}
          bars={bars((d) => d.costUsd, usd)}
        />
        <div className="agp-counts">
          <StatBlock label="Cards rejected" value={s.approvals.filed ? <span title={`${s.approvals.rejected} of ${s.approvals.filed} filed`}>{s.approvals.rejected}</span> : <span title="No cards filed this week">0</span>} tone={s.approvals.rejected ? "bad" : undefined} />
          <StatBlock label="Runs failed" value={s.runsFailed} tone={s.runsFailed ? "bad" : undefined} />
        </div>
      </div>
    </Section>
  );
}
