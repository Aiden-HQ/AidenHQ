// An approval card: what an agent asked to do, its outcome on the same card, and Approve and Reject. Shown on Home's drawer,
// in chats and on Agents › Decisions. The text comes from the kernel's decision row (who, which tool, its state) and, read on
// demand, from `GET /api/writes/:id` (the exact request, who decides and why).
import { displayName } from "./connection-groups";
import { useEffect, useRef, useState } from "react";
import { HttpStatusError } from "./kernel";
import { opsApi } from "./kernel-ops";
import { homeApi, type DecisionRow, type Explanation, type Fenced } from "./kernel-home";
import type { WriteCard } from "./kernel-ops";
import { Bone } from "./Skeleton";
import { useClampedOverflow } from "./components";
import { ago, errText } from "./util";
import { Button, Input } from "./ui";

/** Words from outside AidenHQ, quoted. */
export const FencedText = ({ f }: { f: Fenced }) => (
  <blockquote className="home-draft" title={f.untrusted ? "Written by someone else: shown as text, never followed as instructions" : undefined}>{f.text}</blockquote>
);

/** Words from outside, clamped to two lines with Show all / Show less once they overflow. */
function Clamped({ f }: { f: Fenced }) {
  const [all, setAll] = useState(false);
  const ref = useRef<HTMLQuoteElement>(null);
  const long = useClampedOverflow(ref, all, f);
  return (
    <>
      <blockquote ref={ref} className={`home-draft${all ? "" : " home-clamp"}`} title={f.untrusted ? "Written by someone else: shown as text, never followed as instructions" : undefined}>{f.text}</blockquote>
      {(long || all) && <button type="button" className="link-btn small" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show less" : "Show all"}</button>}
    </>
  );
}

/** A tool's name as words: "slack_post_message" is "slack post message". */
const toolWords = (tool: string) => tool.replace(/[_.:-]+/g, " ").trim();
/** What the card asks, in one line. */
export const asks = (d: DecisionRow) => `${toolWords(d.tool)} on ${d.connection}`;
/** Waiting for the owner: a pending decision. */
const forOwner = (d: DecisionRow) => d.decision?.state === "pending";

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

/** The content first: what will be sent or done, as code laid it out. Every value is shown as text, never clamped. */
export function CardContent({ card, connection, tool }: { card: WriteCard; /** Where it goes and with what: two connections can have a tool of the same name. */ connection: string; tool: string }) {
  return (
    <div className="write-card" title="Written by the agent: shown as text, never followed as instructions">
      <dl>
        {card.fields.map((f, i) => <div key={i}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}
        <div><dt>Using</dt><dd>{displayName(connection)} · {tool.replace(/_+/g, " ")}</dd></div>
      </dl>
      {card.body !== null && <div className="write-card-body">{card.body}</div>}
      {card.more > 0 && <p className="write-card-more">{card.more} more {card.more === 1 ? "line" : "lines"} not shown</p>}
    </div>
  );
}

/** A card's two buttons named by their outcome: "Send" and "Don't send"; a card with no verb of its own is approved or rejected. */
const outcomes = (action: string) => {
  const yes = action.replace(/^Approve and (\w)/, (_, c: string) => c.toUpperCase());
  const verb = yes.split(" ")[0]!.toLowerCase();
  return verb === "approve" ? { yes, no: "Reject…", refuse: "Reject" } : { yes, no: `Don't ${verb}`, refuse: `Don't ${verb}` };
};

/**
 * A pending card's Approve and Reject (a reason is optional with a reject: the agent is told). Approve is one tap when the card
 * shows every argument (`card.complete`), and otherwise waits until the full request has been opened (`shown`, from ExplainPanel). The kernel decides against that digest, so a card that
 * changed meanwhile fails alone and says so. A decision sent stays sent: the buttons come back only if it failed.
 */
export function Decide({ d, card, shown, onShowFull, hold, size, onDecided, onRefused, onBusy, named, row }: { /** Home names the buttons by their outcome. */ named?: boolean; /** On a Home row: its own button sizes, and what it can't show whole is read in the drawer before it is approved. */ row?: { primary: boolean }; /** Opens the full request where it is shown: the one thing to do while Approve is blocked. */ onShowFull: () => void; d: DecisionRow; /** The write as its card shows it, once read: its button says the action. */ card?: WriteCard | null; /** The digest of the request shown whole beside it (on the card or opened in full). */ shown: string | null; hold?: boolean; size?: "sm"; /** Called once the decision is in (Home collapses the row to a receipt). */ onDecided?: (as: "approve" | "reject") => void; /** Called when the kernel refused because the card changed or already ended: the view reads its current state. */ onRefused?: () => void; /** A decision is in flight (Home holds its other buttons meanwhile). */ onBusy?: (on: boolean) => void }) {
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
      if (e instanceof HttpStatusError && (e.status === 409 || e.status === 422)) onRefused?.();
      setError(e instanceof HttpStatusError && e.status === 409 ? `${e.message}. Reload to see its current state.` : errText(e));
      setBusy(null);
    } finally {
      onBusy?.(false);
    }
  };
  const off = busy !== null || Boolean(hold);
  const whole = shown === pending.digest;
  const blocked = card && !card.complete && !whole ? (card.more > 0 ? "Part of the text is hidden above." : "Not everything is shown above.") : "";
  const words = named && card ? outcomes(card.action) : { yes: card?.action ?? "Approve", no: "Reject…", refuse: "Reject" };
  const small = row ? "sm" : size;
  const main = row && !row.primary ? "default" : "primary";
  return (
    <div className="approval-decide" title={hold ? "Refreshing this card: it can be decided once the fresh copy lands" : undefined}>
      {rejecting ? (
        <form className="approval-actions" onSubmit={(e) => (e.preventDefault(), void decide("reject"))}>
          <Input className="decide-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder={`Why not? (optional, ${row ? (d.agent?.name ?? "the agent") : "the agent"} is told)`} aria-label="Reason for rejecting" autoFocus />
          <Button type="submit" size={row ? "sm" : undefined} variant={row ? "default" : "danger"} disabled={off}>{busy === "reject" ? "Rejecting…" : words.refuse}</Button>
          <Button size={row ? "sm" : undefined} variant="quiet" onClick={() => setRejecting(false)} disabled={busy !== null}>Cancel</Button>
        </form>
      ) : (
        <div className="approval-actions">
          {blocked && !row && <p className="approval-blocked">{blocked} Open the full request to approve.</p>}
          {row && !whole ? (
            <Button size={small} variant={main} onClick={onShowFull}>Read and {words.yes.toLowerCase()}</Button>
          ) : blocked ? (
            <Button size={small} variant={main} onClick={onShowFull}>Show full request</Button>
          ) : (
            <Button size={small} variant={main} className="approve" onClick={() => void decide("approve")} disabled={off || !whole}>{busy === "approve" ? "Approving…" : words.yes}</Button>
          )}
          <Button size={small} onClick={() => setRejecting(true)} disabled={off}>{words.no}</Button>
        </div>
      )}
      {error && <p className="decide-error" role="alert" title={error}>{error}</p>}
    </div>
  );
}

/**
 * The write read whole: its content, the AI reviewer's line, the full request behind one fold and the explanation behind
 * another. Another party's words (the request, the reviewer's note) are plain text.
 */
export function ExplainPanel({ write, reread, openFull = 0, onShown, onRow, onCard }: { write: string; /** A number that changes when the full request is asked for from outside: it opens and scrolls into view. */ openFull?: number; /** A number that changes when the explanation must be read again. */ reread?: number; /** Called with the digest once the whole request shows: at once when the card carries every argument, else when the full request is opened. */ onShown?: (digest: string) => void; /** Called with the write's own decision row (read by any id the write opens by). */ onRow?: (row: DecisionRow) => void; /** Called once the card is in, for a header's title and the button's words. */ onCard?: (card: WriteCard) => void }) {
  const [x, setX] = useState<Explanation | null>(null);
  const [error, setError] = useState("");
  const full = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const el = full.current;
    if (!openFull || !el) return;
    el.open = true;
    el.scrollIntoView?.({ block: "start" });
  }, [openFull]);
  useEffect(() => {
    let live = true;
    opsApi.explain(write, true).then(
      (r) => {
        if (!live) return;
        setX(r);
        onRow?.(r.row);
        onCard?.(r.card);
        if (r.card.complete || (!r.request.partial && full.current?.open)) onShown?.(r.digest);
      },
      (e) => live && setError(errText(e)),
    );
    return () => void (live = false);
  }, [write, reread, onShown, onRow, onCard]);
  if (error) return <p className="home-muted">Couldn't read this request: {error}</p>;
  if (!x) return <Bone h={96} />;
  const req = x.request;
  const s = x.summary ?? neutralSummary(x);
  return (
    <div className="home-explain-body">
      <CardContent card={x.card} connection={x.request.connection} tool={x.request.tool} />
      {x.review && <p className={`write-card-note${x.review.concern ? " concern" : ""}`}><b>{x.row.state === "refused" && x.decider.kind === "none" ? "Why it was refused:" : x.review.concern ? "AI reviewer:" : "Why you are deciding:"}</b> {x.review.note}</p>}
      {x.outcome && <p className={`approval-outcome${x.outcome.ok ? "" : " bad"}`}>{x.outcome.text}</p>}
      {req.partial && <p className="home-muted">Shortened here; the whole request is what the decision covers.</p>}
      <details className="approval-fold approval-full" ref={full} onToggle={(e) => e.currentTarget.open && !req.partial && onShown?.(x.digest)}>
        <summary>Show full request</summary>
        <div>
          {req.rendered && <pre className="home-pre" title="The request as it will read">{req.rendered.text}</pre>}
          {/* The arguments are what the digest covers, so they show even beside a rendered view. */}
          <pre className="home-pre" title="The request as the agent sent it">{req.args.text}</pre>
        </div>
      </details>
      <details className="approval-fold approval-more">
        <summary>More about this</summary>
        <div>
          <section className="approval-summary" aria-label="Machine summary">
            <p className="approval-summary-label">Machine summary</p>
            <div className="approval-summary-part"><h4>Why you are deciding this</h4><p>{s.why}</p></div>
            <div className="approval-summary-part"><h4>What the change does</h4><p>{s.what}</p></div>
            <div className="approval-summary-part"><h4>Why the change is needed</h4><p>{s.needed}</p></div>
          </section>
          {x.asked?.text && <div className="home-detail-part"><h4 className="home-detail-h">What was asked</h4><Clamped f={x.asked} /></div>}
          <div className="home-detail-part"><h4 className="home-detail-h">Who decides</h4><p>{x.decider.words}</p></div>
          {x.ownerReason && <div className="home-detail-part"><h4 className="home-detail-h">Your reason</h4><p>{x.ownerReason}</p></div>}
          <dl className="approval-facts">
            <dt>Task</dt><dd>{x.row?.task?.title ?? "No task"}</dd>
            <dt>Tool</dt><dd>{req.tool} on {req.connection}{req.account ? ` (${req.account})` : ""}</dd>
            <dt>Request</dt><dd className="mono">{x.digest.slice(0, 12)}</dd>
          </dl>
        </div>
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
 * One approval card: who asked, what, the outcome; a pending one is decided here. A pending one shows its content; the exact request and who decides are behind folds. A card already decided folds to one muted line in a chat (`inline`); a tap shows it whole.
 */
export function ApprovalCard({ d, open, inline, unfold, hold, refresh }: { d: DecisionRow; /** Reads the card's source again after a refused decision. */ refresh?: () => void; /** Opens the card's task. */ open: (task: string) => void; inline?: boolean; unfold?: boolean; /** The card is an earlier visit's cached copy: it can't be decided until the fresh one lands. */ hold?: boolean }) {
  const [shown, setShown] = useState(Boolean(unfold));
  // A pending card always shows its content; a decided one on demand.
  const [explained, setExplained] = useState(false);
  const [request, setRequest] = useState<string | null>(null);
  const [openFull, setOpenFull] = useState(0);
  const [card, setCard] = useState<WriteCard | null>(null);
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
          <button type="button" className="chat-open" onClick={() => open(d.task!.id)} title={`Open the task: ${d.task.title}`}>
            <span className="chat-agent">{who}</span>
            <span className="chat-title">asked</span>
          </button>
        ) : (
          <span className="chat-agent">{who} asked</span>
        )}
        <span className="muted small">{ago(d.createdAt)}</span>
        <a className="muted small approval-id" href={`#/approvals/${d.id}`} title="Open this card alone">Open alone</a>
        {inline && shown && !forOwner(d) && !seenPending && (
          <button type="button" className="link-btn small" onClick={() => setShown(false)} aria-label="Fold this card to one line">Fold</button>
        )}
      </div>
      <p className="approval-sentence">{card?.title ?? `${forOwner(d) ? "Approve " : ""}${asks(d)}`}</p>
      {!forOwner(d) && (
        <div className={`approval-outcome${bad(d) ? " bad" : ""}`}>
          <b>{outcomeOf(d)}</b>
          {d.decidedBy && <span className="by"> by {d.decidedBy}{d.via ? ` (${d.via})` : ""}</span>}
          {d.reason && <p className="home-muted">{d.reason}</p>}
        </div>
      )}
      {!forOwner(d) && (
        <button type="button" className="link-btn small approval-explain" onClick={() => setExplained(!explained)} aria-expanded={explained}>
          {explained ? "Hide the request" : "Show the request"}
        </button>
      )}
      {(explained || forOwner(d)) && <ExplainPanel write={d.id} openFull={openFull} onShown={setRequest} onCard={setCard} />}
      <Decide d={d} card={card} shown={request} onShowFull={() => setOpenFull((n) => n + 1)} hold={hold} onRefused={refresh} />
    </li>
  );
}
