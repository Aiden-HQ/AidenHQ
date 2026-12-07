// A schedule is a cron line: Aiden writes it, and the owner can edit it here. The preview says the line in words, with its time zone
// and next runs; the server's answer stays the truth on save.
import { useId } from "react";
import { minGapOf, nextRuns } from "@aidenhq/sdk/schedule";
import { cronText } from "./settings-format";
import { runTime } from "./util";

const NEXT = 3;

/** The line's next runs in `zone`, or null when the SDK can't read it (the scheduler's answer on save stays the truth). */
function runsOf(cron: string, zone: string): Date[] | null {
  try {
    return minGapOf([cron]) === null ? null : nextRuns([cron], zone, new Date(), NEXT);
  } catch {
    return null;
  }
}

export function SchedulePreview({ value, zone }: { value: string; zone: string }) {
  const cron = value.trim().split(/\s+/).join(" ");
  if (!cron) return null;
  const runs = runsOf(cron, zone);
  if (!runs) return <p className="sched-preview muted" role="status">No preview for this line: the scheduler checks it when you save.</p>;
  return (
    <p className="sched-preview" role="status">
      <b>{cronText(cron)}</b>
      <span className="muted"> · {zone}</span>
      <span className="muted"> · {runs.length ? `next: ${runs.map((d) => runTime(d.toISOString(), zone)).join("; ")}` : "no run in the next two years"}</span>
    </p>
  );
}

export function ScheduleField({ value, onChange, zone, label = "Schedule (cron)", disabled }: { value: string; onChange: (v: string) => void; zone: string; label?: string; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="sched-field">
      <label className="ui-field-label" htmlFor={id}>{label}</label>
      <input id={id} className="ui-input sched-cron" value={value} disabled={disabled} placeholder="0 8 * * 1-5" onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      <SchedulePreview value={value} zone={zone} />
    </div>
  );
}
