// "Why was this decided" on a write (a card, a Decisions row, a write in an agent's Activity): who decided, why, what was
// asked and the exact request, read on demand (GET /api/writes/:id). The reviewer's note, the task's words and the request
// are other people's text: plain text in fenced blocks, never markdown.
import { useEffect, useState } from "react";
import { SignInRequired } from "./kernel";
import { opsApi, type Explanation } from "./kernel-ops";
import { SkeletonLines } from "./Skeleton";
import { Tag, type TagTone } from "./ui";
import "./explain.css";

const WHO: Record<Explanation["decider"]["kind"], { label: string; tone: TagTone }> = {
  code: { label: "Code rule", tone: "neutral" },
  reviewer: { label: "AI reviewer", tone: "accent" },
  owner: { label: "You", tone: "ok" },
  "pending-owner": { label: "You (waiting)", tone: "needs" },
  none: { label: "Nobody yet", tone: "neutral" },
};

/** `version`: what the row has reached (its state); a new one reads the explanation again, so an open one never keeps a stale path. */
export function Explain({ id, version, onSignIn }: { id: string; version?: string; onSignIn?: () => void }) {
  const [x, setX] = useState<Explanation | null>(null);
  const [error, setError] = useState("");
  const [full, setFull] = useState(false);
  useEffect(() => {
    let live = true;
    opsApi.explain(id, full).then(
      (r) => live && setX(r),
      (e) => (e instanceof SignInRequired ? onSignIn?.() : live && setError(e instanceof Error ? e.message : String(e))),
    );
    return () => void (live = false);
  }, [id, full, version, onSignIn]);
  if (error) return <div className="xp"><p className="xp-note">Couldn't explain this: {error}</p></div>;
  if (!x) return <div className="xp" aria-busy="true"><SkeletonLines lines={4} /></div>;
  const who = WHO[x.decider.kind];
  const r = x.request;
  return (
    <div className="xp" role="region" aria-label="Why this was decided">
      <div className="xp-who">
        <span className="xp-k">Decided by</span>
        <Tag tone={who.tone}>{who.label}</Tag>
        <span className="xp-words">{x.decider.words}</span>
      </div>
      {x.path.length > 0 && (
        <ol className="xp-path" aria-label="What happened">
          {x.path.map((p, i) => <li key={i}>{p}</li>)}
        </ol>
      )}
      {(x.review || x.ownerReason || x.outcome) && (
        <div className="xp-grid">
          {x.review && (
            <section className="xp-block">
              <h5>Reviewer's note</h5>
              <pre className="xp-fence" data-label="The reviewer's words">{x.review.note}</pre>
            </section>
          )}
          {x.ownerReason && (
            <section className="xp-block">
              <h5>Your reason</h5>
              <pre className="xp-fence" data-label="Your words">{x.ownerReason}</pre>
            </section>
          )}
          {x.outcome && (
            <section className="xp-block">
              <h5>What happened</h5>
              <p className={x.outcome.ok ? "" : "st-error"}>{x.outcome.text}</p>
            </section>
          )}
        </div>
      )}
      <section className="xp-block">
        <h5>What was asked</h5>
        {x.asked ? <pre className="xp-fence xp-scroll" data-label="The task's words">{x.asked.text}</pre> : <p className="muted">The task couldn't be read.</p>}
      </section>
      <section className="xp-block">
        <h5>The exact request</h5>
        {r.rendered && <pre className="xp-fence" data-label="What it sends">{r.rendered.text}</pre>}
        <details className="xp-diff" open={!r.rendered}>
          <summary>{r.connection} · {r.tool}{r.account ? ` · ${r.account}` : ""}</summary>
          <pre className="xp-fence xp-scroll" data-label="Its arguments">{r.args.text}</pre>
        </details>
        {r.partial && !full && <button className="btn sm" onClick={() => setFull(true)}>Show all of it</button>}
        <p className="muted small" title={x.digest}>The decision covers exactly this request.</p>
      </section>
    </div>
  );
}
