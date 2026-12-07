// A schedule is a cron line: Aiden writes it, and the owner can edit it here. The preview says the line in words, with its time zone
// and next runs; the server's answer stays the truth on save.
import { useId } from "react";
import { nextRuns } from "@aidenhq/sdk/schedule";
import { cronText } from "./settings-format";
import { runTime } from "./util";

const NEXT = 3;

/** The next runs of a cron line in `zone`, or why it can't be read (a bad line, or a zone the browser doesn't know). */
function runsOf(cron: string, zone: string): { runs: Date[] } | { problem: string } {
  if (!/^\S+( \S+){4}$/.test(cron)) return { problem: "A cron line has five fields: minute, hour, day, month, weekday (like 0 8 * * 1-5). Ask Aiden to write one." };
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    return { problem: `"${zone}" isn't a time zone: use a name like Europe/London.` };
  }
  try {
    const runs = nextRuns([cron], zone, new Date(), NEXT);
    return runs.length ? { runs } : { problem: "That cron line never runs." };
  } catch {
    return { problem: "That isn't a cron line the scheduler reads." };
  }
}

/** What is wrong with a typed cron line, or null. */
export const cronProblem = (text: string, zone: string): string | null => {
  const r = runsOf(text.trim(), zone);
  return "problem" in r ? r.problem : null;
};

export function SchedulePreview({ value, zone }: { value: string; zone: string }) {
  const cron = value.trim();
  if (!cron) return null;
  const r = runsOf(cron, zone);
  if ("problem" in r) return <p className="sched-preview sched-bad" role="status">{r.problem}</p>;
  return (
    <p className="sched-preview" role="status">
      <b>{cronText(cron)}</b>
      <span className="muted"> · {zone}</span>
      <span className="muted"> · next: {r.runs.map((d) => runTime(d.toISOString(), zone)).join("; ")}</span>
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
