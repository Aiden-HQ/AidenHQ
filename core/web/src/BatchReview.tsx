// Approve several cards at once, without lowering the single approve's floor: the sheet lists each selected card's whole
// request (GET /api/writes/:id?full=true), and "Approve all" turns on only once every request has loaded whole with the
// digest its decision covers. Each decision is its own POST; a refused one stays listed with why.
import { useCallback, useState } from "react";
import { ExplainPanel, asks } from "./ApprovalCard";
import { SignInRequired } from "./kernel";
import { homeApi, type NeedRow } from "./kernel-home";
import { Button, Dialog } from "./ui";

export type CardRow = NeedRow & { kind: "approval" };

export function BatchReview({ rows, onClose, onDecided, onSignIn }: { rows: CardRow[]; onClose: () => void; onDecided: (row: CardRow, as: "approve" | "reject") => void; onSignIn: () => void }) {
  // The digest each request was shown whole with, by write id.
  const [shown, setShown] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const mark = useCallback((write: string, digest: string) => setShown((s) => (s[write] === digest ? s : { ...s, [write]: digest })), []);
  const open = rows.filter((r) => !done.has(r.decision.id));
  const ready = open.length > 0 && open.every((r) => r.decision.decision && shown[r.decision.id] === r.decision.decision.digest);

  const approveAll = async () => {
    setBusy(true);
    setErrors({});
    for (const r of open) {
      const d = r.decision.decision;
      if (!d) continue;
      try {
        await homeApi.decide(d.id, d.digest, "approve");
        setDone((s) => new Set(s).add(r.decision.id));
        onDecided(r, "approve");
      } catch (e) {
        if (e instanceof SignInRequired) return (setBusy(false), onSignIn());
        setErrors((x) => ({ ...x, [r.decision.id]: (e as Error).message }));
      }
    }
    setBusy(false);
  };
  // Everything went through: the sheet has nothing left to show.
  if (rows.length > 0 && open.length === 0) queueMicrotask(onClose);

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`Review ${rows.length} request${rows.length === 1 ? "" : "s"}`}
      actions={
        <>
          <Button variant="quiet" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" onClick={() => void approveAll()} disabled={!ready || busy} title={ready ? undefined : "Approve once every whole request shows"}>
            {busy ? "Approving…" : `Approve all ${open.length}`}
          </Button>
        </>
      }
    >
      <div className="home-batch-list">
        {open.map((r) => (
          <section key={r.decision.id} className="home-batch-item" aria-label={asks(r.decision)}>
            <h3>{r.agent ? `${r.agent.name}: ` : ""}{asks(r.decision)}</h3>
            <Whole write={r.decision.id} mark={mark} onSignIn={onSignIn} />
            {errors[r.decision.id] && <p className="decide-error" role="alert">{errors[r.decision.id]}</p>}
          </section>
        ))}
      </div>
    </Dialog>
  );
}

/** One request, read whole; `onShown` is stable so the read runs once. */
function Whole({ write, mark, onSignIn }: { write: string; mark: (write: string, digest: string) => void; onSignIn: () => void }) {
  const shown = useCallback((digest: string) => mark(write, digest), [write, mark]);
  return <ExplainPanel write={write} onSignIn={onSignIn} onShown={shown} />;
}
