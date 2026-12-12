// Report a problem (Settings › Privacy, `#/settings/privacy?report`): the owner's optional note, then the exact bundle the kernel
// built and holds, then Send. The kernel sends the held bundle, so what the review shows is what goes.
import { useState } from "react";
import { HttpStatusError } from "./kernel";
import { settingsApi } from "./kernel-settings";
import { go, hashQuery, useHash } from "./route";
import { Button, Dialog, Field, SectionCard } from "./ui";

type Prepared = Awaited<ReturnType<typeof settingsApi.reportPreview>>;
type Step = { at: "write" } | { at: "review"; prepared: Prepared } | { at: "sent" };

const PATH = "#/settings/privacy";
const NOTE_MAX = 2000;

const why = (e: unknown) => (e instanceof HttpStatusError ? e.body.why : e instanceof Error ? e.message : "Something went wrong.");

/** The Privacy page's card: what a report is and the button that opens it. */
export function ReportProblemCard() {
  return (
    <SectionCard title="Report a problem">
      <p className="st-hint">Something not working? Send the AidenHQ team a one-time report about this server. You see exactly what it holds before anything is sent.</p>
      <div>
        <Button onClick={() => go(`${PATH}?report`)}>Report a problem</Button>
      </div>
    </SectionCard>
  );
}

/** The dialog, open while the address carries `?report` (so Help and the palette can link to it). */
export function ReportProblemDialog() {
  const hash = useHash();
  const open = hashQuery(hash).has("report");
  return open ? <ReportFlow onClose={() => go(PATH)} /> : null;
}

function ReportFlow({ onClose }: { onClose: () => void }) {
  const [note, setNote] = useState("");
  const [step, setStep] = useState<Step>({ at: "write" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (f: () => Promise<void>) => async () => {
    setBusy(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(why(e));
    } finally {
      setBusy(false);
    }
  };
  const review = run(async () => setStep({ at: "review", prepared: await settingsApi.reportPreview(note) }));
  const send = (prepared: Prepared) =>
    run(async () => {
      await settingsApi.reportSend(prepared.id);
      setStep({ at: "sent" });
    });
  const problem = error && <p className="ui-field-error" role="alert">{error}</p>;

  if (step.at === "sent")
    return (
      <Dialog open onClose={onClose} title="Report sent" actions={<Button onClick={onClose}>Done</Button>}>
        <p>Thanks. The team reads every report.</p>
      </Dialog>
    );
  if (step.at === "review")
    return (
      <Dialog
        open
        wide
        onClose={onClose}
        title="Review report"
        actions={
          <>
            <Button onClick={() => (setError(null), setStep({ at: "write" }))} disabled={busy}>Back</Button>
            <Button variant="primary" onClick={send(step.prepared)} disabled={busy}>{busy ? "Sending…" : "Send report"}</Button>
          </>
        }
      >
        <p>This is exactly what will be sent to the AidenHQ team.</p>
        <pre className="st-privacy-json" tabIndex={0} aria-label="The report">{JSON.stringify(step.prepared.report, null, 2)}</pre>
        {problem}
      </Dialog>
    );
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title="Report a problem"
      actions={
        <>
          <Button variant="quiet" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={review} disabled={busy}>{busy ? "Preparing…" : "Review report"}</Button>
        </>
      }
    >
      <Field label="What went wrong? (optional)" help="Sent only with this report. Leave out passwords and private details.">
        {(id, d) => <textarea id={id} aria-describedby={d} className="ui-input st-report-note" rows={5} maxLength={NOTE_MAX} placeholder="What you were doing, and what happened" value={note} onChange={(e) => setNote(e.target.value)} />}
      </Field>
      <div className="st-report-included">
        <p>Also included</p>
        <ul>
          <li>This server's version and kind</li>
          <li>Each connection's state and why, by its official name</li>
          <li>The last update's result</li>
          <li>A health snapshot</li>
        </ul>
      </div>
      {problem}
    </Dialog>
  );
}
