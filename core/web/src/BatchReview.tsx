// Approve several cards at once, without lowering the single approve's floor: the sheet lists each selected card's content
// (GET /api/writes/:id?full=true), and "Approve all" turns on only once every request has been shown whole (on its card, or
// opened in full) with the digest its decision covers. Each decision is its own POST; a refused one stays listed with why.
import { useCallback, useState } from "react";
import { ExplainPanel } from "./ApprovalCard";
import { homeApi, type NeedRow } from "./kernel-home";
import { SignInRequired } from "./kernel";
import { Button, Dialog } from "./ui";
import { errText } from "./util.js";

export type CardRow = NeedRow & { kind: "approval" };

export function BatchReview({ rows, onClose, onDecided }: { rows: CardRow[]; onClose: () => void; onDecided: (row: CardRow, as: "approve" | "reject") => void }) {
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
        setErrors((x) => ({ ...x, [r.decision.id]: errText(e) }));
        // Signed out: the rest are not sent.
        if (e instanceof SignInRequired) break;
      }
    }
    setBusy(false);
  };
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`Review ${rows.length} request${rows.length === 1 ? "" : "s"}`}
      actions={
        <>
          <Button variant="quiet" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" onClick={() => void approveAll()} disabled={!ready || busy} title={ready ? undefined : "Open each full request that is not shown whole"}>
            {busy ? "Approving…" : `Approve all ${open.length}`}
          </Button>
        </>
      }
    >
      <div className="home-batch-list">
        {open.map((r) => (
          <section key={r.decision.id} className="home-batch-item" aria-label={r.title}>
            <h3>{r.agent ? `${r.agent.name}: ` : ""}{r.title}</h3>
            <Whole write={r.decision.id} mark={mark} />
            {errors[r.decision.id] && <p className="decide-error" role="alert">{errors[r.decision.id]}</p>}
          </section>
        ))}
      </div>
    </Dialog>
  );
}

/** One request, read whole; `onShown` is stable so the read runs once. */
function Whole({ write, mark }: { write: string; mark: (write: string, digest: string) => void }) {
  const shown = useCallback((digest: string) => mark(write, digest), [write, mark]);
  return <ExplainPanel write={write} onShown={shown} />;
}
