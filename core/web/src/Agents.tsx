// The helpers behind the team, on the Team page under "Behind the scenes": every agent that isn't a teammate as an org tree,
// where it stands, what it is on now, its next scheduled run and its last result; a row opens in place to the rest, and says what
// is wrong with it (failed work, work with nothing to wake it, updates missed). "Pause every agent" is one save with Undo.
import { needAgents } from "./needs";
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { QUIET_WHY, WORK_STATE } from "../../sdk/src/state-names";
import { agentChange, agentsApi, enabledRev, isTeammate, takesChat, type Attention, type RosterAgent, type Scorecard, type TaskRef } from "./kernel-agents";
import type { useLiveSave } from "./live-save";
import { tasksApi } from "./kernel-tasks";
import { useHome } from "./queries";
import { usdShort } from "./format";
import { Button, Dialog, Face, faceProps, faceStateOf, StatusDot, type StatusTone } from "./ui";
import { titleOf } from "./shared/library-title";
import { ago, elapsed, runAt as when, cssVars, closestTo, errText } from "./util";
import "./agent-work.css";

const OUTCOME: Record<string, { text: string; tone: "ok" | "bad" | "meh" }> = {
  succeeded: { text: WORK_STATE.done, tone: "ok" },
  done: { text: WORK_STATE.done, tone: "ok" },
  failed: { text: WORK_STATE.failed, tone: "bad" },
  error: { text: WORK_STATE.failed, tone: "bad" },
  timed_out: { text: "Timed out", tone: "bad" },
  cancelled: { text: WORK_STATE.stopped, tone: "meh" },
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

/** Where the agent stands, from its jobs: working, queued, ready, failed or paused by the owner. */
function standing(a: RosterAgent, now: number): { text: string; tone: StatusTone } {
  switch (a.state) {
    case "working": return { text: a.workingSince ? `${WORK_STATE.working} ${elapsed(a.workingSince, now)}` : WORK_STATE.working, tone: "working" };
    case "paused": return { text: WORK_STATE.paused, tone: "needs" };
    case "failing": return { text: WORK_STATE.failed, tone: "failed" };
    case "queued": return { text: WORK_STATE.queued, tone: "idle" };
    default: return { text: WORK_STATE.ready, tone: "idle" };
  }
}

/** The soonest scheduled run that isn't paused. */
const nextRun = (a: RosterAgent) => a.schedules.filter((r) => !r.paused && r.nextRunAt).sort((x, y) => x.nextRunAt!.localeCompare(y.nextRunAt!))[0];

/** A click on the row's background opens it; links and buttons inside keep their own clicks. */
const fromRow = (e: MouseEvent, f: () => void) => {
  if (!closestTo(e.target, "a, button")) f();
};

type Flag = { word: string; tone: StatusTone; line: ReactNode; action?: { label: string; run: () => Promise<unknown> } };

/** What is wrong with a helper, most pressing first. */
function flagOf(a: RosterAgent, attention: Attention): Flag | undefined {
  const failed = attention.failed.find((r) => r.agent.key === a.key);
  if (failed) return { word: WORK_STATE.failed, tone: "failed", line: <a href={`#/t/${failed.task.id}`}>{failed.task.title}{failed.why ? `: ${failed.why.text}` : ""}</a>, action: { label: "Try again", run: () => tasksApi.retry(failed.task.id) } };
  const behind = attention.behind.find((r) => r.agent.key === a.key);
  if (behind) return { word: "Missed updates", tone: "needs", line: `Missed updates from ${behind.sources.join(", ") || behind.kinds.join(", ") || "what it listens for"}.`, action: { label: "Catch up", run: () => agentsApi.resync(behind.id) } };
  const quiet = attention.idle.find((r) => r.agent.key === a.key);
  if (quiet) return { word: WORK_STATE.quiet, tone: "needs", line: <><a href={`#/t/${quiet.task.id}`}>{quiet.task.title}</a>: {QUIET_WHY.toLowerCase()}</> };
  return undefined;
}

/** The closed section's one line: how many helpers need a look. */
const summaryOf = (flags: Flag[]) =>
  [...new Set(flags.map((f) => f.word))].map((w) => { const n = flags.filter((f) => f.word === w).length; return `${n} ${n === 1 ? "has" : "have"} ${w === "Missed updates" ? "missed updates" : `${w.toLowerCase()} work`}`; }).join(", ");

export function BehindTheScenes({ roster, attention, reload }: { roster: RosterAgent[]; attention: Attention; reload: () => unknown }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const home = useHome().data;
  const helpers = roster.filter((a) => !isTeammate(a));
  if (!helpers.length) return null;
  const now = Date.now();
  const toggle = (id: string) => setOpen((o) => (o.delete(id) ? new Set(o) : new Set(o).add(id)));
  const flags = new Map(helpers.flatMap((a) => { const f = flagOf(a, attention); return f ? [[a.id, f] as const] : []; }));
  const needsOf = (key: string) => home?.needs.rows.filter((n) => needAgents(n).includes(key)) ?? [];
  // Home carries only the newest Needs-you rows: an agent's count from them is a floor, and none found proves nothing.
  const needsPartial = !home || home.needs.asks > home.needs.rows.filter((r) => r.group === "ask").length;
  const act = async (id: string, f: () => Promise<unknown>) => {
    setBusy(id);
    setError("");
    try {
      await f();
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  const table = (label: string, agents: RosterAgent[]) =>
    agents.length > 0 && (
      <section className="fleet-section" aria-label={label}>
        <h2 className="fleet-section-head">{label}</h2>
        <ul className="fleet" role="list" aria-label={label}>
          <li className="fleet-cols" aria-hidden="true">
            <span>Agent</span>
            <span>State</span>
            <span>Now</span>
            <span>Next run</span>
            <span>Last result</span>
            <span />
          </li>
          {orgTree(agents).map(({ a, depth }) => {
            const flag = flags.get(a.id);
            return (
              <AgentRow key={a.id} a={a} depth={depth} now={now} open={open.has(a.id)} toggle={() => toggle(a.id)} needs={needsOf(a.key)} partial={needsPartial} flag={flag && (
                <div className="helper-flag">
                  <StatusDot tone={flag.tone}>{flag.word}</StatusDot>
                  <span>{flag.line}</span>
                  {flag.action && <Button size="sm" disabled={busy === a.id} onClick={() => void act(a.id, flag.action!.run)}>{flag.action.label}</Button>}
                </div>
              )} />
            );
          })}
        </ul>
      </section>
    );
  return (
    <details className="behind-box">
      <summary>
        Behind the scenes <span>Helpers for your teammates</span>
        {flags.size > 0 && <StatusDot tone="needs">{summaryOf([...flags.values()])}</StatusDot>}
      </summary>
      <div className="behind-body">
        {error && <p className="offline" role="alert">{error}</p>}
        {table("Came with AidenHQ", helpers.filter((a) => !a.own))}
        {table("Made by you", helpers.filter((a) => a.own))}
      </div>
    </details>
  );
}

/** One save that pauses every agent still enabled, each on the revision its own page showed, so Undo puts them all back. */
export function PauseEveryone({ open, onClose, roster, live }: { open: boolean; onClose: () => void; roster: RosterAgent[]; live: ReturnType<typeof useLiveSave> }) {
  const [busy, setBusy] = useState(false);
  const pauseAll = async () => {
    setBusy(true);
    try {
      await live.save(roster.filter((a) => a.state !== "paused").map((a) => agentChange(a.id, "enabled", false, enabledRev(a))));
    } catch (e) {
      live.fail(e);
    } finally {
      setBusy(false);
      onClose();
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Pause every agent?"
      actions={
        <>
          <Button variant="quiet" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void pauseAll()}>{busy ? "Pausing…" : "Pause every agent"}</Button>
        </>
      }
    >
      <p>No agent takes new work until you resume it. Work already running finishes. You can undo this for 30 seconds.</p>
    </Dialog>
  );
}

const taskLink = (t: TaskRef) => <a key={t.id} href={`#/t/${t.id}`} title={t.title}>{t.identifier} {t.title}</a>;

function AgentRow({ a, depth, now, open, toggle, needs, partial, flag: problem }: { a: RosterAgent; depth: number; now: number; open: boolean; toggle: () => void; needs: { task: TaskRef | null }[]; partial: boolean; flag?: ReactNode }) {
  const st = standing(a, now);
  const next = nextRun(a);
  const last = a.lastRunStatus ? outcome(a.lastRunStatus) : null;
  const detail = `agent-detail-${a.id}`;
  const flag = st.tone === "needs" || st.tone === "failed" ? " flag" : last?.tone === "bad" ? " flag-bad" : "";
  const busy = a.running > 0 || a.queued > 0;
  return (
    <li style={depth ? (cssVars({ "--depth": depth })) : undefined} className={`fleet-row${a.running ? " busy" : ""}${open ? " open" : ""}${flag}${depth ? " nested" : ""}`}>
      <div className="fleet-main" onClick={(e) => fromRow(e, toggle)}>
        <div className="fleet-who">
          <span className="crew-portrait"><Face seed={a.key} {...faceProps(a.teammate?.face)} state={faceStateOf(a)} size={36} label={a.name} /></span>
          <div className="fleet-name">
            <h3><span className="fleet-name-text">{a.name}</span></h3>
            {(a.key === "chief-of-staff" ? "Your chief of staff" : a.title || a.teammate?.job) && <p title={a.description || undefined}>{a.key === "chief-of-staff" ? "Your chief of staff" : a.title || a.teammate?.job}</p>}
          </div>
        </div>
        <div className="fleet-status">
          <span className="fleet-sr">State</span>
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
      {problem}
      {open && (
        <div className="fleet-detail" id={detail}>
          <section>
            <h4>About</h4>
            <dl className="fleet-facts">
              <dt>From</dt>
              <dd>{a.module ? `${titleOf(a.module)} add-on` : "You"}</dd>
              <dt>Today</dt>
              <dd><TodaySpend id={a.key} /></dd>
              <dt>Model</dt>
              <dd title={a.model}>{a.model || "the default"}</dd>
              <dt>Jobs at once</dt>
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
