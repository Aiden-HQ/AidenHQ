// An agent's page (#/agents/all/<key>/<tab>): who it is and what it is doing, what waits on you, its tasks, what happened
// (Activity), its handbook and its settings. Every edit here is a setting saved at once, with "Saved · Undo". A teammate's chat
// is on its own page.
import { useCallback, useEffect, useState } from "react";
import { AgentActivity } from "./AgentActivity";
import { AgentHandbook } from "./AgentHandbook";
import { AgentSettings } from "./AgentSettings";
import { useLive } from "./events";
import { SignInRequired } from "./kernel";
import { usdFine as usd } from "./format";
import { agentChange, agentRev, agentsApi, takesChat, teammateOf, type AgentPage as AgentView, type BehindRow, type Scorecard } from "./kernel-agents";
import type { NeedRow } from "./kernel-home";
import { SavedReceipt, useLiveSave } from "./live-save";
import { needHref, needText } from "./needs";
import { QUERIES, useQuery } from "./queries";
import { SkeletonLines } from "./Skeleton";
import { ago, stampOpts } from "./util";
import { Button, EmptyState, Face, ListRow, ListRows, Menu, PageHeader, Section, StatBlock, StatusDot, Tabs, hueClass, faceProps, faceStateOf } from "./ui";
import "./settings.css";
import "./agent-page.css";
import "./agent-work.css";

export type AgentTab = "overview" | "activity" | "handbook" | "settings";
const TABS: [AgentTab, string][] = [["overview", "Overview"], ["activity", "Activity"], ["handbook", "Handbook"], ["settings", "Settings"]];
const TASK_WORD: Record<string, string> = { open: "Open", waiting_owner: "Waiting", done: "Done", cancelled: "Stopped" };
const TASK_TONE = { open: "working", waiting_owner: "needs", done: "done", cancelled: "idle" } as const;

export function AgentPage({ agentKey, tab, onSignIn }: { agentKey: string; tab: AgentTab; go?: (hash: string) => void; onSignIn: () => void }) {
  const [page, setPage] = useState<AgentView | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(
    () => agentsApi.page(agentKey).then((p) => (setPage(p), setError("")), (e) => (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e)))),
    [agentKey, onSignIn],
  );
  const [note, setNote] = useState("");
  const roster = useQuery(QUERIES.roster, onSignIn);
  // One reload for what this page and the roster behind the sidebar show, after a save or an event.
  const reload = useCallback(() => Promise.all([load(), roster.reload()]), [load, roster.reload]);
  useLive(["fleet", "tasks", "settings"], load);
  const live = useLiveSave(reload, onSignIn);
  if (!page)
    return (
      <main className="page wide agp" aria-busy={!error}>
        {error ? <EmptyState action={<a className="btn" href="#/agents/all">Back to All agents</a>}>{/not found|no such/i.test(error) ? `No agent called ${agentKey}.` : `Couldn't load this agent: ${error}`}</EmptyState> : <SkeletonLines lines={6} />}
      </main>
    );
  const p = page.profile;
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
    paused ? <StatusDot tone="idle">Paused</StatusDot>
    : needTotal ? <><StatusDot tone="needs">Needs you</StatusDot><span className="agp-ctx">{needTotal === 1 ? "1 thing is waiting on you" : `${needTotal} things are waiting on you`}</span></>
    : p.state === "working" ? <><StatusDot tone="hue">Working</StatusDot>{p.now[0] && <span className="agp-ctx">on <a href={`#/t/${p.now[0].id}`} title={p.now[0].title}>{p.now[0].identifier} {p.now[0].title}</a></span>}</>
    : p.state === "failing" ? <><StatusDot tone="failed">Failing</StatusDot>{p.stateNote && <span className="agp-ctx">{p.stateNote}</span>}</>
    : <><StatusDot tone="idle">Idle</StatusDot>{p.lastRunAt && <span className="agp-ctx">last ran {ago(p.lastRunAt)}</span>}</>;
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
  return (
    <main className={`page wide agp ${hueClass(p.name)}`}>
      <PageHeader
        crumb={<><a href="#/agents/all">All agents</a> / {p.name}</>}
        face={<Face seed={p.key} {...faceProps(teammateOf(p)?.face)} state={faceStateOf(p)} size={56} label={p.name} />}
        title={p.name}
        status={status}
        actions={
          <>
            {takesChat(p) && <a className="btn primary" href={`#/agents/t/${agentKey}`}>Chat with {p.name}</a>}
            <Menu label={`More for ${p.name}`} items={[{ label: paused ? `Resume ${p.name}` : `Pause ${p.name}`, onSelect: () => void pause() }, ...(paused ? [] : [{ label: `Pause and stop ${p.name} now`, onSelect: () => void stop() }])]} />
          </>
        }
      />
      <div className="agp-saved"><SavedReceipt live={live} />{note && live.receipt && <span className="agp-note" role="status"> {note}</span>}</div>
      <Tabs label={`${p.name} sections`} tabs={TABS} value={tab} href={(t) => `#/agents/all/${agentKey}${t === "overview" ? "" : `/${t}`}`} />
      {tab === "overview" && (
        <div className="agp-grid">
        <div className="agp-main">
          {page.behind.length > 0 && <Behind rows={page.behind} onDone={reload} onSignIn={onSignIn} />}
          {needs.length > 0 && <Section title="Needs you" count={needTotal}><NeedRows rows={needs} /></Section>}
          {open.length > 0 && <Section title="Open tasks" count={open.length}><Rows rows={open} /></Section>}
          {waiting.length > 0 && <Section title="Waiting" count={waiting.length}><Rows rows={waiting} /></Section>}
          <Section title="Finished tasks" count={finished.length || undefined}>
            {finished.length ? <Rows rows={finished} /> : <EmptyState>{needTotal + open.length + waiting.length ? "No finished tasks yet." : `No tasks yet. Give ${p.name} something to do and it shows up here.`}</EmptyState>}
          </Section>
        </div>
        <Week agentKey={agentKey} onSignIn={onSignIn} />
        </div>
      )}
      {tab === "activity" && <AgentActivity page={page} onSignIn={onSignIn} />}
      {tab === "handbook" && <AgentHandbook page={page} live={live} onSignIn={onSignIn} />}
      {tab === "settings" && <AgentSettings page={page} live={live} reload={reload} onSignIn={onSignIn} />}
    </main>
  );
}

const Rows = ({ rows }: { rows: AgentView["tasks"] }) => (
  <ListRows>
    {rows.map((r) => <ListRow key={r.task.id} href={`#/t/${r.task.id}`} status={<StatusDot tone={TASK_TONE[r.status]}>{TASK_WORD[r.status]}</StatusDot>} title={r.task.title} tip={`${r.task.identifier} · ${r.task.title}`} time={ago(r.updatedAt)} timeTitle={new Date(r.updatedAt).toLocaleString(undefined, stampOpts())} />)}
  </ListRows>
);

const NEED_WORD: Record<NeedRow["kind"], string> = { approval: "Approval", answer: "Answer", open: "Waiting", failed: "Failed", delivery: "Delivery" };
const NEED_TONE: Record<NeedRow["kind"], "needs" | "failed"> = { approval: "needs", answer: "needs", open: "needs", failed: "failed", delivery: "needs" };

const NeedRows = ({ rows }: { rows: NeedRow[] }) => (
  <ListRows>
    {rows.map((r) => (
      <ListRow key={`${r.kind}:${r.id}`} href={needHref(r)} status={<StatusDot tone={NEED_TONE[r.kind]}>{NEED_WORD[r.kind]}</StatusDot>} title={needText(r)} tip={`${r.agent?.name ?? "An agent"}: ${needText(r)}`} id={r.task?.identifier} time={ago(r.since)} timeTitle={new Date(r.since).toLocaleString(undefined, stampOpts())} />
    ))}
  </ListRows>
);

/** Subscriptions of this agent that fell behind the log's retention: Resync starts each again from now. */
function Behind({ rows, onDone, onSignIn }: { rows: BehindRow[]; onDone: () => unknown; onSignIn: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const resync = async (b: BehindRow) => {
    setBusy(b.id);
    setError("");
    try {
      await agentsApi.resync(b.id);
      await onDone();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError(e instanceof Error ? e.message : String(e));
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
function Week({ agentKey, onSignIn }: { agentKey: string; onSignIn: () => void }) {
  const [s, setS] = useState<Scorecard | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => agentsApi.scorecard(agentKey).then(setS, (e) => (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e)))), [agentKey, onSignIn]);
  useEffect(() => void load(), [load]);
  useLive(["tasks", "fleet"], load);
  const info = "Diagnostics, not a ranking: agents have different jobs.";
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
          sub={`${s.cost.perDone !== null ? `${usd(s.cost.perDone)} per finished task` : "No finished tasks"}${s.cost.usd > 0 && !s.cost.billed ? ", some calls unbilled" : ""}`}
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
