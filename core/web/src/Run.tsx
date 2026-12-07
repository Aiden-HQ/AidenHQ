import { useEffect, useState } from "react";
import { SignInRequired } from "./kernel";
import { opsApi, type RunTrace } from "./kernel-ops";
import { SkeletonLines } from "./Skeleton";
import { StatusDot, type StatusTone } from "./ui/StatusDot";
import { ago, clockOpts, stampOpts } from "./util";
import { usdMin as usd } from "./format";

const dur = (ms: number | null) => (ms == null ? "—" : ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const TONE: Record<string, StatusTone> = { running: "working", done: "done", succeeded: "done", failed: "failed", parked: "idle" };
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { ...clockOpts(), second: "2-digit" });

/**
 * One attempt as a trace (a drawer at #/r/<attempt id>): the task it worked on, what it wrote out step by step, the writes
 * it asked for, why it ended, and its model calls with cost. Everything the agent produced is plain text (never markdown).
 */
export function RunPage({ id, onClose, onSignIn }: { id: string; onClose: () => void; onSignIn: () => void }) {
  const [run, setRun] = useState<RunTrace | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    opsApi.trace(id).then(
      (r) => live && setRun(r),
      (e) => (e instanceof SignInRequired ? onSignIn() : live && setError(e instanceof Error ? e.message : String(e))),
    );
    return () => void (live = false);
  }, [id, onSignIn]);
  const tokens = run?.ledger.reduce((t, r) => ({ input: t.input + r.input, cached: t.cached + r.cached, output: t.output + r.output }), { input: 0, cached: 0, output: 0 });
  return (
    <div className="drawer-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer run-page" role="dialog" aria-label="Run">
        <header className="drawer-head">
          <span className="ident">{run ? <a href={`#/t/${run.task.id}`} className="run-task">{run.task.title}</a> : "Run"}</span>
          <span className="spacer" />
          <button className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </header>
        <div className="drawer-scroll">
          {error && <p className="run-note">{error}</p>}
          {!run && !error && <SkeletonLines lines={6} />}
          {run && (
            <>
              <dl className="run-facts">
                <dt>Agent</dt><dd>{run.agent.name}</dd>
                <dt>State</dt><dd><StatusDot tone={TONE[run.state] ?? "info"}>{run.state}</StatusDot></dd>
                <dt>Started</dt><dd>{`${new Date(run.startedAt).toLocaleString(undefined, stampOpts())} (${ago(run.startedAt)} ago)`}</dd>
                <dt>Duration</dt><dd>{dur(run.durationMs)}</dd>
                <dt>Tokens</dt><dd>{tokens && run.ledger.length ? `${tok(tokens.input)} in (${tok(tokens.cached)} cached) · ${tok(tokens.output)} out` : "—"}</dd>
                <dt>Cost</dt><dd>{usd(run.usd)}</dd>
              </dl>
              {run.why && <p className="run-note bad">{run.why}</p>}
              <section>
                <h4>What it did</h4>
                {run.outputs.length ? (
                  <ol className="run-timeline">
                    {run.outputs.map((o, i) => (
                      <li key={i}>
                        <time>{time(o.at)}</time>
                        <span className="run-name">{o.step}</span>
                        <span className="run-text">{o.text}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="run-note">No steps recorded.</p>
                )}
              </section>
              {run.writes.length > 0 && (
                <section>
                  <h4>Writes it asked for</h4>
                  <ul className="run-timeline">
                    {run.writes.map((w) => (
                      <li key={w.id}>
                        <span className="run-name">{w.state}</span>
                        <span className="run-text">{w.connection} · {w.tool}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {run.ledger.length > 0 && (
                <section>
                  <h4>Model calls</h4>
                  <table className="run-table">
                    <tbody>
                      {run.ledger.map((r, i) => (
                        <tr key={i} className={r.status !== "ok" ? "bad" : ""}>
                          <td>{r.step}</td><td>{r.model?.split("/").pop() ?? ""}</td><td>{tok(r.input + r.cached)} in</td><td>{tok(r.output)} out</td><td>{usd(r.usd)}</td><td>{r.status !== "ok" ? r.status : ""}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
              <details className="run-details">
                <summary>Details</summary>
                <dl className="run-facts"><dt>Attempt</dt><dd><code>{run.id}</code></dd></dl>
              </details>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
