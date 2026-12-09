// What a task started, under its header on the task page: the Feature cost strip (what the task and everything under it cost and
// how long it ran) and the Delegated strip (a chip per sub-task, a table of every level on a click). The read is the task's own
// `lineage` (core/src/board/reads/tasks.ts lineageOf); a task that delegated nothing shows neither.
import { useMemo, useState } from "react";
import type { IssueView, Lineage } from "./kernel-tasks";
import { usdShort as usd, plural } from "./format";
import { Monogram, StatusDot, type StatusTone } from "./ui";

type Row = Lineage["rows"][number];

const TONE: Record<Row["state"], [StatusTone, string]> = {
  working: ["working", "Working"],
  needs_you: ["needs", "Needs you"],
  blocked: ["idle", "Blocked"],
  queued: ["idle", "Queued"],
  failed: ["failed", "Failed"],
  done: ["done", "Done"],
  cancelled: ["idle", "Dismissed"],
};
const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
/** A span of time as people say it: minutes under an hour, hours and minutes under two days, then days. */
export function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}
const took = (r: Row, now: number) => (r.startedAt ? span((r.endedAt ? Date.parse(r.endedAt) : now) - Date.parse(r.startedAt)) : "-");

/** The sub-tasks under a row, whatever the depth: what its chip adds to its own cost. */
const under = (rows: Row[], r: Row): Row[] => rows.filter((x) => x.parent === r.task.id).flatMap((x) => [x, ...under(rows, x)]);
/** What waits on the owner comes first; the rest keep their order. */
const needsFirst = (rows: Row[]) => [...rows].sort((a, b) => Number(b.state === "needs_you") - Number(a.state === "needs_you"));

export function FeatureCostStrip({ lineage, now = Date.now() }: { lineage: Lineage; now?: number }) {
  const t = lineage.total;
  const elapsed = t.firstAt ? (t.running || !t.lastAt ? now : Date.parse(t.lastAt)) - Date.parse(t.firstAt) : null;
  return (
    <div className="lin-strip fc-strip">
      <span className="lin-lead">Feature cost</span>
      <span className="lin-num" title="Billed model spend on this task and everything under it">{usd(t.usd)}</span>
      {elapsed !== null && <span className="lin-num" title={t.running ? "From the first run's start to now: work is still going" : "From the first run's start to the last run's end"}>{span(elapsed)}{t.running ? " so far" : ""}</span>}
      <span className="lin-num">{plural(t.runs, "run")}</span>
      <span className="lin-num">{plural(t.tasks, "task")}{t.partial ? " (more not counted)" : ""}</span>
    </div>
  );
}

export function LineageStrip({ lineage, now = Date.now() }: { lineage: Lineage; now?: number }) {
  const [table, setTable] = useState<boolean | null>(null);
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const top = useMemo(() => needsFirst(lineage.rows.filter((r) => r.depth === 1)), [lineage]);
  if (!top.length) return null;
  const waiting = lineage.rows.some((r) => r.state === "needs_you");
  const shown = table ?? waiting;
  const fold = (id: string) => setUnfolded((u) => { const n = new Set(u); if (!n.delete(id)) n.add(id); return n; });
  const t = lineage.total;
  const line = (r: Row, sub: boolean) => {
    const [tone, word] = TONE[r.state];
    const kids = lineage.rows.some((x) => x.parent === r.task.id);
    return (
      <tr key={r.task.id} className={sub ? "lin-g" : undefined}>
        <td>
          {!sub && <button type="button" className="lin-fold" aria-label={unfolded.has(r.task.id) ? "Fold sub-tasks" : "Show sub-tasks"} style={kids ? undefined : { visibility: "hidden" }} onClick={() => fold(r.task.id)}>{unfolded.has(r.task.id) ? "−" : "+"}</button>}
          <span className="lin-ag">{r.agent && <Monogram name={r.agent} size={18} />}{r.agent ?? "-"}</span>
        </td>
        <td className="lin-task"><a href={`#/t/${r.task.identifier}`} title={r.task.identifier}>{r.task.title}</a></td>
        <td className="lin-model">{r.model?.split("/").pop() ?? "-"}</td>
        <td><StatusDot tone={tone}>{word}</StatusDot></td>
        <td className={`lin-latest${r.state === "failed" ? " bad" : ""}`} title={r.latest?.text}>{r.latest?.text ?? ""}</td>
        <td className="r">{r.tokens ? tokens(r.tokens) : "-"}</td>
        <td className="r">{usd(r.usd)}</td>
        <td className="r">{took(r, now)}</td>
      </tr>
    );
  };
  return (
    <>
      <div className="lin-strip">
        <span className="lin-lead">Delegated <span className="lin-num">{top.length} · {usd(t.usd)}</span></span>
        <div className="lin-chips">
          {top.slice(0, 4).map((r) => {
            const sub = under(lineage.rows, r);
            const cost = r.usd + sub.reduce((n, x) => n + x.usd, 0);
            const [tone, word] = TONE[r.state];
            return (
              <button key={r.task.id} type="button" className={`lin-chip s-${tone}`} title={`${r.agent ?? "Nobody"}: ${r.task.title} (${word})`} onClick={() => setTable(!shown)}>
                {r.agent && <Monogram name={r.agent} size={18} />}
                <span className="lin-chip-name">{r.agent ?? r.task.identifier}</span>
                <span className="lin-c">{sub.length > 0 && `+${sub.length}`}{sub.length > 0 && cost > 0 && " · "}{cost > 0 && usd(cost)}</span>
              </button>
            );
          })}
          {top.length > 4 && <button type="button" className="link-btn lin-more" onClick={() => setTable(true)}>+{top.length - 4} more</button>}
        </div>
        <button type="button" className="link-btn lin-tog" aria-expanded={shown} onClick={() => setTable(!shown)}>{shown ? "Hide table ▴" : "Show table ▾"}</button>
      </div>
      {shown && (
        <div className="lin-table-wrap">
          <table className="lin-table">
            <thead><tr><th>Agent</th><th>Task</th><th>Model</th><th>Status</th><th>Latest</th><th className="r">Tokens</th><th className="r">Cost</th><th className="r">Time</th></tr></thead>
            <tbody>
              {top.flatMap((r) => [line(r, false), ...(unfolded.has(r.task.id) ? under(lineage.rows, r).map((g) => line(g, true)) : [])])}
              <tr className="lin-tot">
                <td colSpan={2}>{plural(t.tasks, "task")}{t.running && " · running"}{waiting && " · needs you"}{lineage.rows.some((r) => r.state === "failed") && " · failed"}</td>
                <td /><td /><td />
                <td className="r">{tokens(t.tokens)}</td>
                <td className="r">{usd(t.usd)}</td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** The two strips for a task, from its own read. */
export function TaskLineage({ issue }: { issue: IssueView }) {
  return issue.lineage ? <><FeatureCostStrip lineage={issue.lineage} /><LineageStrip lineage={issue.lineage} /></> : null;
}
