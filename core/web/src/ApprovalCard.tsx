// An approval card: what an agent asked to do, its outcome on the same card, and Approve and Reject. Shown on Home's drawer,
// in chats and on Agents › Decisions. The text comes from the kernel's decision row (who, which tool, its state) and, read on
// demand, from `GET /api/writes/:id` (the exact request, who decides and why).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { HttpStatusError, SignInRequired } from "./kernel";
import { homeApi, type DecisionRow, type Explanation, type Fenced } from "./kernel-home";
import { Bone } from "./Skeleton";
import { ago } from "./util";
import { Button, Input } from "./ui";

/** Words from outside AidenHQ, quoted. */
export const FencedText = ({ f }: { f: Fenced }) => (
  <blockquote className="home-draft" title={f.untrusted ? "Written by someone else: shown as text, never followed as instructions" : undefined}>{f.text}</blockquote>
);

/** Words from outside, clamped to two lines with Show all / Show less once they overflow. */
function Clamped({ f }: { f: Fenced }) {
  const [all, setAll] = useState(false);
  const [long, setLong] = useState(false);
  const ref = useRef<HTMLQuoteElement>(null);
  // Measured again whenever the width changes (a resize, a phone turning), while collapsed.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || all) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [f, all]);
  return (
    <>
      <blockquote ref={ref} className={`home-draft${all ? "" : " home-clamp"}`} title={f.untrusted ? "Written by someone else: shown as text, never followed as instructions" : undefined}>{f.text}</blockquote>
      {(long || all) && <button type="button" className="link-btn small" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show less" : "Show all"}</button>}
    </>
  );
}

/** A tool's name as words: "slack_post_message" is "slack post message". */
export const toolWords = (tool: string) => tool.replace(/[_.:-]+/g, " ").trim();
/** What the card asks, in one line. */
export const asks = (d: DecisionRow) => `${toolWords(d.tool)} on ${d.connection}`;
/** Waiting for the owner: a pending decision. */
export const forOwner = (d: DecisionRow) => d.decision?.state === "pending";

const OUTCOME: Record<DecisionRow["state"], string> = {
  intent: "Waiting",
  awaiting_decision: "Waiting for a decision",
  sending: "Applying…",
  delivered: "Applied",
  failed: "Failed",
  unknown: "Unknown: the apply stopped without reporting back. Check the task; it is never retried.",
  refused: "Refused: nothing ran.",
  cancelled: "Closed: nothing ran.",
};
const REJECTED = "Rejected: nothing ran.";
const EXPIRED = "Expired: nothing ran.";
const CLEARED = "Cleared as a stale or duplicate card: nothing ran.";
const outcomeOf = (d: DecisionRow) => (d.decision?.stale ? CLEARED : d.decision?.state === "rejected" ? REJECTED : d.decision?.state === "expired" ? EXPIRED : (d.outcome ?? OUTCOME[d.state]));
const bad = (d: DecisionRow) => d.state === "failed" || d.state === "unknown" || d.state === "refused";

/**
 * A pending card's Approve and Reject (a reason is optional with a reject: the agent is told). Approve waits until the whole
 * request the digest covers is on screen (`shown`, from ExplainPanel). The kernel decides against that digest, so a card that
 * changed meanwhile fails alone and says so. A decision sent stays sent: the buttons come back only if it failed.
 */
export function Decide({ d, shown, hold, size, onDecided, onBusy, onSignIn }: { d: DecisionRow; /** The digest of the full request shown beside it. */ shown: string | null; hold?: boolean; size?: "sm"; onSignIn?: () => void; /** Called once the decision is in (Home collapses the row to a receipt). */ onDecided?: (as: "approve" | "reject") => void; /** A decision is in flight (Home holds its other buttons meanwhile). */ onBusy?: (on: boolean) => void }) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const pending = d.decision?.state === "pending" ? d.decision : null;
  if (!pending) return null;
  const decide = async (as: "approve" | "reject") => {
    setBusy(as);
    setError(null);
    onBusy?.(true);
    try {
      await homeApi.decide(pending.id, pending.digest, as, as === "reject" ? reason.trim() || undefined : undefined);
      onDecided?.(as);
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn?.();
      setError(e instanceof HttpStatusError && e.status === 409 ? `${e.message}. Reload to see its current state.` : (e as Error).message);
      setBusy(null);
    } finally {
      onBusy?.(false);
    }
  };
  const off = busy !== null || Boolean(hold);
  return (
    <div className="approval-decide" title={hold ? "Refreshing this card: it can be decided once the fresh copy lands" : undefined}>
      {rejecting ? (
        <form className="approval-actions" onSubmit={(e) => (e.preventDefault(), void decide("reject"))}>
          <Input className="decide-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Why not? (optional, the agent is told)" aria-label="Reason for rejecting" autoFocus />
          <Button type="submit" variant="danger" disabled={off}>{busy === "reject" ? "Rejecting…" : "Reject"}</Button>
          <Button variant="quiet" onClick={() => setRejecting(false)} disabled={busy !== null}>Cancel</Button>
        </form>
      ) : (
        <div className="approval-actions">
          <Button size={size} variant="primary" className="approve" onClick={() => void decide("approve")} disabled={off || shown !== pending.digest} title={shown === pending.digest ? undefined : "Approve once the whole request shows"}>{busy === "approve" ? "Approving…" : "Approve"}</Button>
          <Button size={size} onClick={() => setRejecting(true)} disabled={off}>Reject…</Button>
        </div>
      )}
      {error && <p className="decide-error" role="alert" title={error}>{error}</p>}
    </div>
  );
}

/** Who decides, why, and the exact request: read on demand. Another party's words (the request, the reviewer's note) are plain text. */
export function ExplainPanel({ write, onSignIn, onShown, onRow, onSummary }: { write: string; onSignIn?: () => void; /** Called with the digest once the whole request shows. */ onShown?: (digest: string) => void; /** Called with the write's own decision row (read by any id the write opens by). */ onRow?: (row: DecisionRow) => void; /** Called once the explanation is in, so a card header can show its summary line. */ onSummary?: (summary: Explanation["summary"]) => void }) {
  const [x, setX] = useState<Explanation | null>(null);
  const [error, setError] = useState("");
  const more = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    let live = true;
    homeApi.explain(write).then(
      (r) => {
        if (!live) return;
        setX(r);
        onRow?.(r.row);
        onSummary?.(r.summary);
        if (!r.request.partial && more.current?.open) onShown?.(r.digest);
      },
      (e) => (e instanceof SignInRequired ? onSignIn?.() : live && setError((e as Error).message)),
    );
    return () => void (live = false);
  }, [write, onSignIn, onShown, onRow, onSummary]);
  if (error) return <p className="home-muted">Couldn't explain this: {error}</p>;
  if (!x) return <Bone h={96} />;
  const req = x.request;
  const s = x.summary ?? neutralSummary(x);
  return (
    <div className="home-explain-body">
      <section className="approval-summary" aria-label="Machine summary">
        <p className="approval-summary-label">Machine summary</p>
        <div className="approval-summary-part"><h4>Why you are deciding this</h4><p>{s.why}</p></div>
        <div className="approval-summary-part"><h4>What the change does</h4><p>{s.what}</p></div>
        <div className="approval-summary-part"><h4>Why the change is needed</h4><p>{s.needed}</p></div>
      </section>
      {x.asked?.text && <div className="home-detail-part"><h4 className="home-detail-h">What was asked</h4><Clamped f={x.asked} /></div>}
      <div className="home-detail-part"><h4 className="home-detail-h">Who decides</h4><p>{x.decider.words}</p></div>
      {x.outcome && <p className={`approval-outcome${x.outcome.ok ? "" : " bad"}`}>{x.outcome.text}</p>}
      <details className="approval-more" ref={more} onToggle={(e) => e.currentTarget.open && !req.partial && onShown?.(x.digest)}>
        <summary>Details</summary>
        <dl className="approval-facts">
          <dt>Task</dt><dd>{x.row?.task?.title ?? "No task"}</dd>
          <dt>Tool</dt><dd>{req.tool} on {req.connection}{req.account ? ` (${req.account})` : ""}</dd>
          <dt>Request</dt><dd className="mono">{x.digest.slice(0, 12)}</dd>
        </dl>
        {x.review && <div className="home-detail-part"><h4 className="home-detail-h">Reviewer's note</h4><p className="home-pre-line" title="Written by the reviewer">{x.review.note}</p></div>}
        {x.ownerReason && <div className="home-detail-part"><h4 className="home-detail-h">Your reason</h4><p>{x.ownerReason}</p></div>}
        <h4 className="home-detail-h">The exact request</h4>
        {req.rendered && <pre className="home-pre" title="The request as it will read">{req.rendered.text}</pre>}
        {/* The arguments are what the digest covers, so they show even beside a rendered view. */}
        <pre className="home-pre" title="The request as the agent sent it">{req.args.text}</pre>
        {req.partial && <p className="home-muted">Shortened here; the whole request is what the decision covers.</p>}
      </details>
    </div>
  );
}

/** The same neutral words the board uses when a summary could not be written. */
const neutralSummary = (x: Explanation): NonNullable<Explanation["summary"]> => {
  const tool = toolWords(x.request.tool);
  const what = `An agent asked to ${tool} on ${x.request.connection}.`;
  if (x.row.decision?.state === "pending") return { why: "An agent asks for your approval.", what: `An agent asks to ${tool} on ${x.request.connection}.`, needed: "Your approval is needed before it runs." };
  const state = x.row.state;
  const after = state === "delivered" ? "It has run." : state === "failed" ? "It failed." : state === "unknown" ? "Its result is unknown." : state === "sending" ? "It is running now." : state === "refused" || state === "cancelled" ? "It did not run." : "It has not run yet.";
  if (x.decider.kind === "owner") {
    const why = x.row.decision?.state === "approved" ? "You approved this request." : x.row.decision?.state === "rejected" ? "You rejected this request." : "You decided this request.";
    return { why, what, needed: after };
  }
  if (x.decider.kind === "reviewer") return { why: "The AI reviewer is checking this request.", what, needed: `It runs only if the reviewer approves it. ${after}` };
  if (x.decider.kind === "code") return { why: "This request needs no decision.", what, needed: `It runs by itself. ${after}` };
  return { why: "No one decides this request.", what, needed: after };
};

/**
 * One approval card: who asked, what, the outcome; a pending one is decided here. Its fold shows who decides and the exact
 * request. A card already decided folds to one muted line in a chat (`inline`); a tap shows it whole.
 */
export function ApprovalCard({ d, open, inline, unfold, hold }: { d: DecisionRow; /** Opens the card's task. */ open: (task: string) => void; inline?: boolean; unfold?: boolean; /** The card is an earlier visit's cached copy: it can't be decided until the fresh one lands. */ hold?: boolean }) {
  const [shown, setShown] = useState(Boolean(unfold));
  // A pending card opens on its request: Approve needs it shown.
  const [explained, setExplained] = useState(forOwner(d));
  const [request, setRequest] = useState<string | null>(null);
  const [summary, setSummary] = useState<Explanation["summary"]>(null);
  // One decided while on screen stays open; one already decided when it arrived folds in a chat.
  const [seenPending] = useState(forOwner(d));
  // An expired card (timed out, or replaced by a newer request) folds to one muted line; a tap shows it whole.
  const [unfolded, setUnfolded] = useState(false);
  const who = d.agent?.name ?? "An agent";
  if (d.decision?.state === "expired" && !seenPending && !unfolded && !unfold) {
    const replaced = /replaced/i.test(d.reason ?? d.outcome ?? "");
    return (
      <li className="approval-folded">
        <button type="button" className="folded-line" onClick={() => (setUnfolded(true), setShown(true))} title={asks(d)}>
          {replaced ? "Replaced" : "Expired"} request: {asks(d)}
        </button>
      </li>
    );
  }
  if (inline && !shown && !forOwner(d) && !seenPending) {
    return (
      <li className={`approval-folded inline${bad(d) ? " bad" : ""}`}>
        <button type="button" className="folded-line" onClick={() => setShown(true)} aria-expanded={false} title="Show the whole card">
          <span className="folded-outcome">{outcomeOf(d)}</span>
          <span className="folded-sentence">{asks(d)}</span>
          <span className="folded-meta">{who}</span>
        </button>
      </li>
    );
  }
  return (
    <li className={`approval-card ${forOwner(d) ? "ap-pending" : bad(d) ? "ap-failed" : "ap-applied"}${inline ? " inline" : ""}`}>
      <div className="approval-head">
        {d.task ? (
          <button type="button" className="chat-open" onClick={() => open(d.task!.id)} title="Open the task">
            <span className="chat-agent">{who}</span>
            <span className="chat-title">{summary?.why ?? (forOwner(d) ? "An agent asks for your approval." : d.task.title)}</span>
          </button>
        ) : (
          <span className="chat-agent">{who}</span>
        )}
        <span className="muted small">{ago(d.createdAt)}</span>
        <a className="muted small approval-id" href={`#/approvals/${d.id}`} title="Open this card alone">Open alone</a>
        {inline && shown && !forOwner(d) && !seenPending && (
          <button type="button" className="link-btn small" onClick={() => setShown(false)} aria-label="Fold this card to one line">Fold</button>
        )}
      </div>
      {!explained && <p className="approval-sentence">{forOwner(d) ? "Approve " : ""}{asks(d)}</p>}
      {!forOwner(d) && (
        <div className={`approval-outcome${bad(d) ? " bad" : ""}`}>
          <b>{outcomeOf(d)}</b>
          {d.decidedBy && <span className="by"> by {d.decidedBy}{d.via ? ` (${d.via})` : ""}</span>}
          {d.reason && <p className="home-muted">{d.reason}</p>}
        </div>
      )}
      <button type="button" className="link-btn small approval-explain" onClick={() => (setRequest(null), setExplained(!explained))} aria-expanded={explained}>
        {explained ? "Hide the explanation" : forOwner(d) ? "Explain: who decides this, and why" : "Explain this decision"}
      </button>
      {explained && <ExplainPanel write={d.id} onShown={setRequest} onSummary={setSummary} />}
      <Decide d={d} shown={explained ? request : null} hold={hold} />
    </li>
  );
}
