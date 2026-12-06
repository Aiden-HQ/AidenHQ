// The fleet strip on Agents › All agents: how many tasks failed and wait for a retry, and the tasks themselves once the count is
// opened. They are Home's failed rows (the kernel's `GET /api/home`); what needs the owner to answer is Home's Needs you, never here.
import { useState } from "react";
import { useLive } from "./events";
import { QUERIES, useQuery } from "./queries";
import { ago } from "./util";
import { ListRow, ListRows, StatusDot } from "./ui";
import { Bone } from "./Skeleton";

/** One line, the same height loading, empty and filled, so the page below it lands where it stays. */
export function AttentionStrip({ onSignIn }: { onSignIn: () => void }) {
  const q = useQuery(QUERIES.home, onSignIn);
  useLive(["home", "tasks"], q.reload, 30_000);
  const [open, setOpen] = useState(false);
  const d = q.data;
  if (!d && q.error)
    return (
      <section className="attn attn-compact" aria-label="What needs attention">
        <div className="attn-head">
          <b className="attn-title">Fleet attention</b>
          <span className="attn-failed" role="status">Unavailable: {q.error}</span>
        </div>
      </section>
    );
  if (!d)
    return (
      <section className="attn attn-compact" role="status" aria-busy="true" aria-label="Loading fleet attention">
        <div className="attn-head">
          <b className="attn-title">Fleet attention</b>
          <span className="attn-counts">
            <button type="button" className="attn-count attn-count-load" tabIndex={-1} disabled aria-hidden><Bone w={7} h={11} /> failed</button>
          </span>
        </div>
      </section>
    );
  const failed = d.needs.rows.filter((r) => r.kind === "failed").sort((a, b) => a.since.localeCompare(b.since));
  return (
    <section className="attn attn-compact" aria-label="What needs attention">
      <div className="attn-head">
        <b className="attn-title">Fleet attention</b>
        <span className="attn-counts">
          <button type="button" className={`attn-count attn-failed${failed.length ? " on" : ""}`} aria-expanded={open} onClick={() => setOpen(!open)}>
            {failed.length} failed
          </button>
        </span>
        {open && failed.length > 0 && <span className="attn-order">oldest first</span>}
      </div>
      {open && failed.length > 0 && (
        <div className="attn-list">
          <ListRows>
            {failed.map((r) => (
              <ListRow key={r.id} status={<StatusDot tone="failed">Failed</StatusDot>} href={`#/t/${r.task.identifier}`} title={r.task.title} id={r.agent.name} time={ago(r.since)} />
            ))}
          </ListRows>
        </div>
      )}
      {open && failed.length === 0 && <p className="attn-none">No task has failed.</p>}
    </section>
  );
}
