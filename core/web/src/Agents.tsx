// Agents › All agents (#/agents/all): every agent as an org tree, where it stands, what it is on now, its next scheduled run and its
// last result; a row opens in place to the rest. Above it, what needs attention: failed work, work with nothing to wake it and
// subscriptions that fell behind (Resync). "Pause every agent" is one save with Undo.
import { useState, type CSSProperties, type MouseEvent } from "react";
import { useLive } from "./events";
import { agentChange, agentsApi, enabledRev, takesChat, type BehindRow, type RosterAgent } from "./kernel-agents";
import { SignInRequired } from "./kernel";
import { SavedReceipt, useLiveSave } from "./live-save";
import { QUERIES, useQuery } from "./queries";
import { FleetSkeleton, Updating } from "./Skeleton";
import { Button, Dialog, Face, ListRow, ListRows, StatusDot, faceStateOf, type StatusTone } from "./ui";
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
  return (
    <main className="page wide">
      {header(`${roster.length} agents, ${working ? `${working} working now` : "none working now"}${needing ? `, ${needing} need${needing === 1 ? "s" : ""} you` : ""}`)}
      <FleetAttention attention={q.data!.attention} onChange={q.reload} onSignIn={onSignIn} />
      {q.error && <div className="offline">Offline: {q.error}. Retrying…</div>}
      <section className="fleet-section" aria-label="Agents">
        <ul className="fleet" role="list" aria-label="Agents">
          <li className="fleet-cols" aria-hidden="true">
            <span>Agent</span>
            <span>Status</span>
            <span>Now</span>
            <span>Next run</span>
            <span>Last result</span>
            <span />
          </li>
          {orgTree(roster).map(({ a, depth }) => <AgentRow key={a.id} a={a} depth={depth} now={now} open={open.has(a.id)} toggle={() => toggle(a.id)} />)}
        </ul>
      </section>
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

function AgentRow({ a, depth, now, open, toggle }: { a: RosterAgent; depth: number; now: number; open: boolean; toggle: () => void }) {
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
            {a.key === "chief-of-staff" && <p>Your chief of staff</p>}
          </div>
        </div>
        <div className="fleet-status">
          <span className="fleet-sr">Status</span>
          <StatusDot tone={st.tone} title={a.stateNote}>{st.text}</StatusDot>
        </div>
        <div className={`fleet-now${busy ? "" : " is-empty"}`}>
          <span className="fleet-label">Now</span>
          {busy && <span className="fleet-line">{[a.running ? `${a.running} running` : "", a.queued ? `${a.queued} queued` : ""].filter(Boolean).join(", ")}</span>}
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
              <span className={`run-status run-${last.tone}`}>{last.text}</span>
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
            <div className="ap-bar">
              <a className="btn primary" href={`#/agents/all/${a.key}`}>Open {a.name}'s page</a>
              {takesChat(a) && a.state !== "paused" && <a className="btn" href={`#/agents/t/${a.key}`}>Chat with {a.name}</a>}
            </div>
          </section>
        </div>
      )}
    </li>
  );
}
