// Agents › All agents (#/agents/all): every agent as an org tree, where it stands, what it is on now, its next scheduled run and its
// last result; a row opens in place to the rest. Above it, what needs attention: failed work, work with nothing to wake it and
// subscriptions that fell behind (Resync). "Pause every agent" is one save with Undo.
import { useEffect, useState, type CSSProperties, type MouseEvent } from "react";
import { useLive } from "./events";
import { agentChange, agentsApi, enabledRev, takesChat, type BehindRow, type RosterAgent, type Scorecard, type TaskRef } from "./kernel-agents";
import { SignInRequired } from "./kernel";
import { SavedReceipt, useLiveSave } from "./live-save";
import { QUERIES, useQuery } from "./queries";
import { FleetSkeleton, Updating } from "./Skeleton";
import { useBuildInClaude } from "./modules/apps-platform/build-in-claude";
import { usdShort } from "./format";
import { Button, Dialog, Face, LinkButton, ListRow, ListRows, StatusDot, faceStateOf, type StatusTone } from "./ui";
import { titleOf } from "./shared/library-title";
import { ago, elapsed, runAt as when } from "./util";
import "./agent-work.css";

const OUTCOME: Record<string, { text: string; tone: "ok" | "bad" | "meh" }> = {
  succeeded: { text: "Done", tone: "ok" },
  done: { text: "Done", tone: "ok" },
  failed: { text: "Failed", tone: "bad" },
  error: { text: "Failed", tone: "bad" },
  timed_out: { text: "Timed out", tone: "bad" },
  cancelled: { text: "Stopped", tone: "meh" },
  interrupted: { text: "Interrupted", tone: "meh" },
};
const outcome = (status: string) => OUTCOME[status] ?? { text: status.replace(/_/g, " "), tone: "meh" as const };

/** The org as indented rows: each agent under whom it reports to; one whose parent isn't listed is a root. */
function orgTree(agents: RosterAgent[]): { a: RosterAgent; depth: number }[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const kids = new Map<string, RosterAgent[]>();
  for (const a of agents) {
    const p = a.reportsTo ? byId.get(a.reportsTo) : undefined;
    if (p && p !== a) kids.set(p.id, [...(kids.get(p.id) ?? []), a]);
  }
  const out: { a: RosterAgent; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (a: RosterAgent, depth: number) => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    out.push({ a, depth });
    for (const k of kids.get(a.id) ?? []) walk(k, depth + 1);
  };
  for (const a of agents) if (!a.reportsTo || !byId.has(a.reportsTo)) walk(a, 0);
  for (const a of agents) walk(a, 0); // a reporting cycle: still listed
  return out;
}

/** Where the agent stands, from its jobs: working, queued, waiting, idle, failing or paused by the owner. */
function standing(a: RosterAgent, now: number): { text: string; tone: StatusTone } {
  switch (a.state) {
    case "working": return { text: a.workingSince ? `Working ${elapsed(a.workingSince, now)}` : "Working", tone: "working" };
    case "paused": return { text: "Paused", tone: "needs" };
    case "failing": return { text: "Failing", tone: "failed" };
    case "queued": return { text: "Queued", tone: "idle" };
    case "waiting": return { text: "Waiting", tone: "idle" };
    default: return { text: "Idle", tone: "idle" };
  }
}

/** The soonest scheduled run that isn't paused. */
const nextRun = (a: RosterAgent) => a.schedules.filter((r) => !r.paused && r.nextRunAt).sort((x, y) => x.nextRunAt!.localeCompare(y.nextRunAt!))[0];

/** A click on the row's background opens it; links and buttons inside keep their own clicks. */
const fromRow = (e: MouseEvent, f: () => void) => {
  if (!(e.target as HTMLElement).closest("a, button")) f();
};

export function CrewView({ onSignIn }: { onSignIn: () => void }) {
  const q = useQuery(QUERIES.roster, onSignIn);
  useLive(["fleet", "tasks", "settings"], q.reload);
  const live = useLiveSave(q.reload, onSignIn);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const home = useQuery(QUERIES.home, onSignIn).data;
  const claude = useBuildInClaude("teammate");
  const roster = q.data?.roster;
  const header = (sub: string) => (
    <header className="page-head">
      <div>
        <h1>All agents</h1>
        <p className="page-sub">{sub}<Updating on={q.stale} /></p>
      </div>
      <span className="spacer" />
      <SavedReceipt live={live} />
      {roster?.some((a) => a.state !== "paused") && <Button variant="quiet" onClick={() => setAsk(true)}>Pause every agent</Button>}
      <Button variant="quiet" title="Copies a prompt for your own Claude Code or Codex session; the agent lands here when it is done" onClick={() => void claude.start()}>Build in Claude</Button>
      <LinkButton variant="primary" href="#/agents/hire">New agent</LinkButton>
    </header>
  );
  if (!roster)
    return (
      <main className="page wide">
        {header(q.error ? "" : "Loading your agents…")}
        {q.error ? <div className="offline">Couldn't load your agents: {q.error}. Retrying…</div> : <FleetSkeleton />}
      </main>
    );
  const now = Date.now();
  const working = roster.filter((a) => a.state === "working").length;
  const needing = roster.filter((a) => a.state === "paused" || a.state === "failing").length;
  const toggle = (id: string) => setOpen((o) => (o.delete(id) ? new Set(o) : new Set(o).add(id)));
  // One revision for every agent still enabled, each on the revision its own page showed, so Undo puts them all back.
  const pauseAll = async () => {
    setBusy(true);
    try {
      await live.save(roster.filter((a) => a.state !== "paused").map((a) => agentChange(a.id, "enabled", false, enabledRev(a))));
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else live.fail(e);
    } finally {
      setBusy(false);
      setAsk(false);
    }
  };
  const needsOf = (key: string) => home?.needs.rows.filter((n) => n.agent?.key === key) ?? [];
  // Home carries only the newest Needs-you rows: an agent's count from them is a floor, and none found proves nothing.
  const needsPartial = !home || home.needs.total > home.needs.rows.length;
  const platform = roster.filter((a) => !a.own);
  const mine = roster.filter((a) => a.own);
  const table = (label: string, agents: RosterAgent[]) => (
    <section className="fleet-section" aria-label={label}>
      <h2 className="fleet-section-head">{label}</h2>
      <ul className="fleet" role="list" aria-label={label}>
        <li className="fleet-cols" aria-hidden="true">
          <span>Agent</span>
          <span>Status</span>
          <span>Now</span>
          <span>Next run</span>
          <span>Last result</span>
          <span />
        </li>
        {orgTree(agents).map(({ a, depth }) => <AgentRow key={a.id} a={a} depth={depth} now={now} open={open.has(a.id)} toggle={() => toggle(a.id)} needs={needsOf(a.key)} partial={needsPartial} />)}
      </ul>
    </section>
  );
  return (
    <main className="page wide">
      {header(`${roster.length} agents, ${working ? `${working} working now` : "none working now"}${needing ? `, ${needing} need${needing === 1 ? "s" : ""} you` : ""}`)}
      {claude.panel}
      <FleetAttention attention={q.data!.attention} onChange={q.reload} onSignIn={onSignIn} />
      {q.error && <div className="offline">Offline: {q.error}. Retrying…</div>}
      {platform.length > 0 && table("Platform agents", platform)}
      {mine.length > 0 ? (
        table("Your agents", mine)
      ) : (
        <section className="fleet-section" aria-label="Your agents">
          <h2 className="fleet-section-head">Your agents</h2>
          <p className="empty-state">Agents you add show here. Use New agent to describe one; the Agent Architect designs it with you.</p>
        </section>
      )}
      <Dialog
        open={ask}
        onClose={() => setAsk(false)}
        title="Pause every agent?"
        actions={
          <>
            <Button variant="quiet" onClick={() => setAsk(false)}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={() => void pauseAll()}>{busy ? "Pausing…" : "Pause every agent"}</Button>
          </>
        }
      >
        <p>No agent takes new work until you resume it. Work already running finishes. You can undo this for 30 seconds.</p>
      </Dialog>
    </main>
  );
}

/** Failed work, work with nothing to wake it, and subscriptions behind the log's retention (Resync starts one again). */
function FleetAttention({ attention, onChange, onSignIn }: { attention: { failed: { task: { id: string; identifier: string; title: string }; agent: { name: string }; since: string; why: { text: string } | null }[]; idle: { task: { id: string; identifier: string; title: string }; agent: { name: string }; since: string }[]; behind: BehindRow[] }; onChange: () => unknown; onSignIn: () => void }) {
  const { failed, idle, behind } = attention;
  const [syncing, setSyncing] = useState<string | null>(null);
  const [error, setError] = useState("");
  if (!failed.length && !idle.length && !behind.length) return null;
  const resync = async (b: BehindRow) => {
    setSyncing(b.id);
    setError("");
    try {
      await agentsApi.resync(b.id);
      await onChange();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncing(null);
    }
  };
  return (
    <section className="attn" aria-label="What needs attention">
      <div className="attn-head"><b className="attn-title">Needs attention</b></div>
      <ListRows>
        {failed.map((r) => <ListRow key={`f${r.task.id}`} status={<StatusDot tone="failed">Failed</StatusDot>} href={`#/t/${r.task.id}`} title={r.task.title} id={r.agent.name} note={r.why?.text} time={ago(r.since)} />)}
        {idle.map((r) => <ListRow key={`i${r.task.id}`} status={<StatusDot tone="needs">Quiet</StatusDot>} href={`#/t/${r.task.id}`} title={r.task.title} id={r.agent.name} note="Nothing will wake it" time={ago(r.since)} />)}
      </ListRows>
      {behind.map((b) => (
        <div key={b.id} className="attn-behind">
          <StatusDot tone="needs">Behind</StatusDot>
          <span>{b.agent.name} fell behind on {b.kinds.join(", ") || "what it listens for"}{b.sources.length ? ` from ${b.sources.join(", ")}` : ""}. Resync starts it again from now.</span>
          <Button size="sm" disabled={syncing === b.id} onClick={() => void resync(b)}>{syncing === b.id ? "Resyncing…" : "Resync"}</Button>
        </div>
      ))}
      {error && <p className="offline" role="alert">{error}</p>}
    </section>
  );
}

const taskLink = (t: TaskRef) => <a key={t.id} href={`#/t/${t.id}`} title={t.title}>{t.identifier} {t.title}</a>;

function AgentRow({ a, depth, now, open, toggle, needs, partial }: { a: RosterAgent; depth: number; now: number; open: boolean; toggle: () => void; needs: { task: TaskRef | null }[]; partial: boolean }) {
  const st = standing(a, now);
  const next = nextRun(a);
  const last = a.lastRunStatus ? outcome(a.lastRunStatus) : null;
  const detail = `agent-detail-${a.id}`;
  const flag = st.tone === "needs" || st.tone === "failed" ? " flag" : last?.tone === "bad" ? " flag-bad" : "";
  const busy = a.running > 0 || a.queued > 0;
  return (
    <li style={depth ? ({ "--depth": depth } as CSSProperties) : undefined} className={`fleet-row${a.running ? " busy" : ""}${open ? " open" : ""}${flag}${depth ? " nested" : ""}`}>
      <div className="fleet-main" onClick={(e) => fromRow(e, toggle)}>
        <div className="fleet-who">
          <span className="crew-portrait"><Face seed={a.key} state={faceStateOf(a)} size={36} label={a.name} /></span>
          <div className="fleet-name">
            <h3><span className="fleet-name-text">{a.name}</span></h3>
            {(a.key === "chief-of-staff" ? "Your chief of staff" : a.title || a.teammate?.job) && <p title={a.description || undefined}>{a.key === "chief-of-staff" ? "Your chief of staff" : a.title || a.teammate?.job}</p>}
          </div>
        </div>
        <div className="fleet-status">
          <span className="fleet-sr">Status</span>
          <StatusDot tone={st.tone} title={a.stateNote}>{st.text}</StatusDot>
        </div>
        <div className={`fleet-now${busy ? "" : " is-empty"}`}>
          <span className="fleet-label">Now</span>
          {busy && (
            <span className="fleet-line fleet-clip">
              {a.now[0] ? taskLink(a.now[0]) : a.running ? `${a.running} running` : null}
              {a.running > 1 && <span className="muted"> +{a.running - 1} more</span>}
              {a.queued > 0 && <span className="muted">{a.now[0] ? ", " : ""}{a.queued} queued</span>}
            </span>
          )}
        </div>
        <div className={`fleet-next${next ? "" : " is-empty"}`}>
          <span className="fleet-label">Next</span>
          {next && (
            <span className="fleet-line" title={next.title}>
              <b>{when(next.nextRunAt!)}</b>
              <span className="muted fleet-clip">{next.title}</span>
            </span>
          )}
        </div>
        <div className={`fleet-last${last ? "" : " is-empty"}`}>
          <span className="fleet-label">Last</span>
          {last && (
            <span className="fleet-line">
              {a.lastTask ? <a className={`run-status run-${last.tone}`} href={`#/t/${a.lastTask.id}`} title={a.lastTask.title}>{last.text}</a> : <span className={`run-status run-${last.tone}`}>{last.text}</span>}
              {a.lastRunAt && <span className="time">{ago(a.lastRunAt, now)}</span>}
            </span>
          )}
        </div>
        <button className="icon-btn subtle fleet-toggle" aria-expanded={open} aria-controls={detail} aria-label={`${open ? "Hide" : "Show"} ${a.name}'s details`} onClick={toggle}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
        </button>
      </div>
      {open && (
        <div className="fleet-detail" id={detail}>
          <section>
            <h4>About</h4>
            <dl className="fleet-facts">
              <dt>From</dt>
              <dd>{a.module ? `${titleOf(a.module)} module` : "Your agent"}</dd>
              <dt>Today</dt>
              <dd><TodaySpend id={a.key} /></dd>
              <dt>Model</dt>
              <dd title={a.model}>{a.model || "the default"}</dd>
              <dt>Parallel jobs</dt>
              <dd>{a.maxParallel}</dd>
              {a.schedules.length > 0 && (
                <>
                  <dt>Routines</dt>
                  <dd>{a.schedules.map((s) => `${s.title}${s.paused ? " (paused)" : ""}`).join(", ")}</dd>
                </>
              )}
            </dl>
            {needs.length > 0 ? (
              <p className="fleet-route"><b>{partial ? "At least " : ""}{needs.length} need{needs.length === 1 && !partial ? "s" : ""} you{needs[0]!.task ? ":" : ""}</b> {needs[0]!.task && taskLink(needs[0]!.task)}</p>
            ) : partial ? null : (
              <p className="fleet-empty">Nothing needs you.</p>
            )}
            <div className="ap-bar">
              <a className="btn primary" href={`#/agents/all/${a.key}`}>Open {a.name}'s page</a>
              {takesChat(a) && a.state !== "paused" && <a className="btn" href={`#/agents/t/${a.key}`}>Chat with {a.name}</a>}
            </div>
          </section>
          <section>
            <h4>Running now</h4>
            {a.now.length || a.queued ? (
              <div className="fleet-jobs">
                {a.now.map((t) => <div key={t.id} className="crew-job">{taskLink(t)}</div>)}
                {a.running > a.now.length && <p className="muted">+{a.running - a.now.length} more running</p>}
                {a.queued > 0 && <p className="agent-queued"><span className="queued-dot" /> {a.queued} queued</p>}
              </div>
            ) : (
              <p className="fleet-empty">Nothing right now.</p>
            )}
          </section>
        </div>
      )}
    </li>
  );
}

/** Today's spend: the scorecard's last day, read once the row is open. */
function TodaySpend({ id }: { id: string }) {
  const [card, setCard] = useState<Scorecard | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    agentsApi.scorecard(id).then((c) => live && setCard(c), () => live && setCard(null));
    return () => void (live = false);
  }, [id]);
  const today = card?.daily.at(-1)?.costUsd;
  return <>{card === undefined ? "…" : today === undefined ? "–" : usdShort(today)}</>;
}
