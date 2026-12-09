// Agents › Decisions (#/agents/decisions): every write an agent asked for, who decided it and how it ended. What waits for the
// owner is on Home (Needs you), never here. Each row opens its explanation.
import { useCallback, useEffect, useState } from "react";
import { SignInRequired } from "./kernel";
import { opsApi, type DecisionRow } from "./kernel-ops";
import { useEvents } from "./events";
import { Explain } from "./Explain";
import { CardListSkeleton } from "./Skeleton";
import { StatusDot, type StatusTone } from "./ui/StatusDot";
import { ago, stamp } from "./util";

/** The most `/api/writes` returns; it has no cursor, so older records are out of reach. */
const DECISIONS_LIMIT = 200;
type Filter = "reviewing" | "done" | "failed" | "all";
const FILTERS: [Filter, string][] = [["reviewing", "Being reviewed"], ["done", "Done"], ["failed", "Failed"], ["all", "All"]];

/** A write that ran at once on code's say-so: reversible work, mostly task bookkeeping. One the AI reviewer passed stays visible. */
const quick = (r: DecisionRow) => !r.decision && r.state === "delivered" && r.decidedBy === "code";
/** Waiting on the AI reviewer. An escalated write waits on the owner (Home), not here. */
const reviewing = (r: DecisionRow) => r.state === "intent" && !r.decision;
const waitsOnOwner = (r: DecisionRow) => r.decision?.state === "pending";
const failed = (r: DecisionRow) => r.state === "failed" || r.state === "unknown" || r.state === "refused";
const inFilter = (r: DecisionRow, f: Filter) => f === "all" || (f === "reviewing" ? reviewing(r) : f === "failed" ? failed(r) : !reviewing(r) && !failed(r) && !waitsOnOwner(r));

function outcome(r: DecisionRow): { tone: StatusTone; text: string } {
  if (reviewing(r)) return { tone: "working", text: "Being reviewed" };
  if (waitsOnOwner(r)) return { tone: "needs", text: "Waiting for you" };
  // A stale reject only cleared a stale or duplicate card: nobody turned the request down.
  if (r.decision?.stale) return { tone: "idle", text: "Cleared" };
  if (r.state === "refused" || r.decision?.state === "rejected") return { tone: "idle", text: "Rejected" };
  if (r.state === "unknown") return { tone: "needs", text: "Unknown result" };
  if (r.state === "failed") return { tone: "failed", text: "Failed" };
  if (r.state === "cancelled" || r.decision?.state === "expired" || r.decision?.state === "cancelled") return { tone: "idle", text: "Didn't run" };
  if (r.state === "sending") return { tone: "working", text: "Sending" };
  return { tone: "done", text: r.decision ? "Approved" : r.decidedBy === "reviewer" ? "Passed AI review" : "Ran at once" };
}

export function DecisionsView({ onSignIn }: { onSignIn: () => void }) {
  const [rows, setRows] = useState<DecisionRow[] | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<Filter | null>(null);
  const [showQuick, setShowQuick] = useState(false);
  const load = useCallback(
    () => opsApi.decisions(DECISIONS_LIMIT).then((r) => (setRows(r.rows), setError("")), (e) => (e instanceof SignInRequired ? onSignIn() : setError(e instanceof Error ? e.message : String(e)))),
    [onSignIn],
  );
  useEffect(() => void load(), [load]);
  useEvents(["approvals"], load);
  const all = rows ?? [];
  const f: Filter = filter ?? (all.some(reviewing) ? "reviewing" : "all");
  const quickCount = all.filter(quick).length;
  const shown = groupTries(all.filter((r) => showQuick || !quick(r)));
  const visible = groupsIn(shown, f);
  const count = (k: Filter) => groupsIn(shown, k).length;
  return (
    <main className="page wide approvals-page">
      <header className="page-head">
        <div>
          <h1>Decisions</h1>
          <p className="page-sub">Every write your agents asked for, and who decided it. What waits for you is on <a href="#/">Home</a>.</p>
        </div>
        <span className="spacer" />
        <div className="seg-tabs" role="tablist" aria-label="Show">
          {FILTERS.map(([k, name]) => (
            <button key={k} role="tab" aria-selected={f === k} className={f === k ? "on" : ""} onClick={() => setFilter(k)}>
              {name}
              <span className="seg-count">{count(k)}</span>
            </button>
          ))}
        </div>
      </header>
      {error && <div className="alert" role="alert">{error} <button className="btn sm" onClick={() => void load()}>Try again</button></div>}
      {!rows ? (
        !error && <CardListSkeleton />
      ) : (
        <section>
          <header className="section-head">
            <h2>{FILTERS.find(([k]) => k === f)![1]}</h2>
            <span className="count">{visible.length}</span>
            <span className="spacer" />
            {quickCount > 0 && (
              <button className={`tag toggle${showQuick ? " on" : ""}`} aria-pressed={showQuick} onClick={() => setShowQuick(!showQuick)} title="Reversible actions that needed no decision, mostly task bookkeeping">
                {showQuick ? "Hide" : "Show"} {quickCount} quick action{quickCount === 1 ? "" : "s"} that ran at once
              </button>
            )}
          </header>
          {all.length >= DECISIONS_LIMIT && <p className="small muted">Showing the newest {DECISIONS_LIMIT} writes. Older ones aren't listed here.</p>}
          {visible.length ? (
            <ul className="history">{visible.map((g) => <Row key={g[0]!.id} group={g} onSignIn={onSignIn} />)}</ul>
          ) : (
            <p className="empty-state">{f === "reviewing" ? "Nothing waits on the AI reviewer." : f === "failed" ? "Nothing failed." : "When an agent asks to write something, it lands here."}</p>
          )}
        </section>
      )}
    </main>
  );
}

/** Retries of one request are one line: rows with the same digest (the exact request) from the same agent on the same task group under the newest, earlier tries counted. Rows with no decision have no digest and stand alone. */
/** A request's try group belongs to a filter by its newest try (group[0]), so a retry that delivered is not shown as failed. */
export function groupsIn(groups: DecisionRow[][], f: Filter): DecisionRow[][] {
  return groups.filter((g) => inFilter(g[0]!, f));
}

export function groupTries(rows: DecisionRow[]): DecisionRow[][] {
  const groups: DecisionRow[][] = [];
  const by = new Map<string, DecisionRow[]>();
  for (const r of rows) {
    const key = r.decision ? `${r.decision.digest}|${r.agent?.key ?? ""}|${r.task?.id ?? ""}` : undefined;
    const held = key ? by.get(key) : undefined;
    if (held) held.push(r);
    else {
      const g = [r];
      groups.push(g);
      if (key) by.set(key, g);
    }
  }
  return groups;
}

function Row({ group, onSignIn }: { group: DecisionRow[]; onSignIn: () => void }) {
  const [open, setOpen] = useState(false);
  const r = group[0]!;
  const o = outcome(r);
  const what = `${r.connection} · ${r.tool}`;
  return (
    <li className={open ? "open" : ""}>
      <button className="history-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="history-state"><StatusDot tone={o.tone}>{o.text}</StatusDot></span>
        <span className="history-who">{r.agent?.name ?? "Someone"}</span>
        <span className="history-what">{r.task?.title ?? what}</span>
        <span className="history-target">{what}{r.decidedBy ? ` · decided by ${r.decidedBy}` : ""}</span>
        {group.length > 1 && <span className="recent-count" title="Earlier attempts at the same request">{group.length} tries</span>}
        <span className="time" title={stamp(r.createdAt)}>{ago(r.createdAt)}</span>
      </button>
      {open && (
        <div className="history-cards">
          {r.task && <p className="small"><a href={`#/t/${r.task.id}`}>Open the task</a></p>}
          {group.map((x) => <Explain key={x.id} id={x.id} version={`${x.state}:${x.decision?.state ?? ""}:${x.decidedBy ?? ""}`} onSignIn={onSignIn} />)}
        </div>
      )}
    </li>
  );
}
