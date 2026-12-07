// A schedule is a cron line: Aiden writes it, and the owner can edit it here. The preview says the line in words, with its time zone
// and next runs; the server's answer stays the truth on save.
import { useId } from "react";
import { MIN_GAP_MINUTES, minGapOf, nextRuns } from "@aidenhq/sdk/schedule";
import { cronText } from "./settings-format";
import { runTime } from "./util";

const NEXT = 3;

/** The next runs of a cron line in `zone`, or why it can't be read (a bad line, or a zone the browser doesn't know). */
function runsOf(text: string, zone: string): { cron: string; runs: Date[] } | { problem: string } {
  const cron = text.trim().split(/\s+/).join(" ");
  if (cron.split(" ").length !== 5) return { problem: "A cron line has five fields: minute, hour, day, month, weekday (like 0 8 * * 1-5). Ask Aiden to write one." };
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    return { problem: `"${zone}" isn't a time zone: use a name like Europe/London.` };
  }
  // The scheduler's own cron reading (a line it can't read, the 15-minute floor) decides; the preview only adds the next runs, which can be none for a line that runs rarely (29 February).
  const gap = minGapOf([cron]);
  if (gap === null) return { problem: "That isn't a cron line the scheduler reads." };
  if (gap < MIN_GAP_MINUTES) return { problem: `That would run every ${gap} minutes at times: a schedule runs at most every ${MIN_GAP_MINUTES} minutes (counting past midnight).` };
  return { cron, runs: nextRuns([cron], zone, new Date(), NEXT) };
}

/** What is wrong with a typed cron line, or null. */
export const cronProblem = (text: string, zone: string): string | null => {
  const r = runsOf(text, zone);
  return "problem" in r ? r.problem : null;
};

export function SchedulePreview({ value, zone }: { value: string; zone: string }) {
  if (!value.trim()) return null;
  const r = runsOf(value, zone);
  if ("problem" in r) return <p className="sched-preview sched-bad" role="status">{r.problem}</p>;
  return (
    <p className="sched-preview" role="status">
      <b>{cronText(r.cron)}</b>
      <span className="muted"> · {zone}</span>
      <span className="muted"> · {r.runs.length ? `next: ${r.runs.map((d) => runTime(d.toISOString(), zone)).join("; ")}` : "no run in the next two years"}</span>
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
