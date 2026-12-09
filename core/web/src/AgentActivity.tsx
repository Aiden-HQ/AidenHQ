// The agent page's Activity tab: each run of this agent, newest first, as it ended: its task, outcome, how long it took, what it
// cost, the error it stopped on and the writes it filed; Open run reads it step by step. A routine's run that found nothing is
// left out. Agent text is shown as plain text, never as markdown.
import { useState } from "react";
import { Explain } from "./Explain";
import { duration, usdMin } from "./format";
import type { AgentPage } from "./kernel-agents";
import { TONE } from "./Run";
import { EmptyState, Section } from "./ui";
import { StatusDot } from "./ui/StatusDot";
import { clockOpts, stampOpts } from "./util";

type RunRow = AgentPage["runs"][number];
const OUTCOME: Record<string, string> = { running: "Running", done: "Done", failed: "Failed", refused: "Refused", superseded: "Stopped" };
const TONES = { ...TONE, refused: "failed", superseded: "idle" } as const;

const dayOf = (iso: string) => {
  const d = new Date(iso), today = new Date();
  const days = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 864e5);
  return days === 0 ? "Today" : days === 1 ? "Yesterday" : d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
};

export function AgentActivity({ page, onSignIn }: { page: AgentPage; onSignIn?: () => void }) {
  const info = "Each time this agent woke up: what it did, how it ended and what it cost.";
  if (!page.runs.length) return <Section title="Activity" info={info}><EmptyState>Nothing yet. Each time it wakes up, what happened shows up here.</EmptyState></Section>;
  const days: [string, RunRow[]][] = [];
  for (const r of page.runs) {
    const d = dayOf(r.startedAt);
    if (days.at(-1)?.[0] === d) days.at(-1)![1].push(r);
    else days.push([d, [r]]);
  }
  const spent = page.runs.reduce((n, r) => n + r.usd, 0);
  const writes = page.runs.reduce((n, r) => n + r.writes.length, 0);
  const failed = page.runs.filter((r) => r.state === "failed").length;
  return (
    <Section title="Activity" count={page.runs.length} info={info}>
      <p className="agp-note" aria-label="Summary of these runs">{usdMin(spent)} spent · {writes === 1 ? "1 write" : `${writes} writes`} · {failed ? `${failed} failed` : "none failed"}</p>
      <div className="tl">
        {days.map(([day, list]) => (
          <section key={day} className="tl-day" aria-label={day}>
            <h3 className="tl-day-head">{day}</h3>
            <ol className="tl-list">
              {list.map((r) => (
                <li key={r.id} className="tl-item">
                  <span className="tl-node" aria-hidden />
                  <div className="tl-card">
                    <div className="tl-head">
                      <time className="tl-time" title={new Date(r.startedAt).toLocaleString(undefined, stampOpts())}>{new Date(r.startedAt).toLocaleTimeString(undefined, clockOpts())}</time>
                      <StatusDot tone={TONES[r.state as keyof typeof TONES] ?? "info"}>{OUTCOME[r.state] ?? r.state}</StatusDot>
                      <a className="tl-task" href={`#/t/${r.task.id}`} title={r.task.title}>{r.task.title}</a>
                    </div>
                    <p className="tl-meta">
                      {r.durationMs !== null && <span>{duration(r.durationMs)}</span>}
                      <span>{usdMin(r.usd)}</span>
                      {r.writes.length > 0 && <span>{r.writes.length === 1 ? "1 write" : `${r.writes.length} writes`}</span>}
                      <a href={`#/r/${r.id}`}>Open run</a>
                    </p>
                    {r.why && <p className={`tl-why${r.state === "failed" || r.state === "refused" ? " bad" : ""}`}>{r.why.text.slice(0, 300)}</p>}
                    {r.writes.length > 0 && (
                      <ul className="tl-writes">
                        {r.writes.map((w) => <WriteLine key={w.id} w={w} onSignIn={onSignIn} />)}
                      </ul>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        ))}
      </div>
    </Section>
  );
}

/** One write the run filed, with Explain: who decided it, why and the exact request, read on demand. */
function WriteLine({ w, onSignIn }: { w: RunRow["writes"][number]; onSignIn?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <code>{w.connection}.{w.tool}</code> <span className="muted">{w.state.replace(/_/g, " ")}</span>{" "}
      <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide" : "Explain"}</button>
      {open && <Explain id={w.id} version={w.state} onSignIn={onSignIn} />}
    </li>
  );
}
