// "When should it run?": one text field for every schedule the owner enters (a task's repeat, a routine's time). The preview reads
// the same parser the server does (services/shared/schedule.ts); the server's answer stays the truth on save.
import { useId } from "react";
import { isRefusal, nextRuns, parseSchedule } from "../../src/schedule";
import { clockFormat } from "./time-format";
import { runTime } from "./util";

export const SCHEDULE_EXAMPLES = ["every weekday at 8am", "every Monday at 9:00", "every 2 hours"];

/** The schedule's words, time zone, next three runs and runs a day, or why it can't be read with two examples that work. */
export function SchedulePreview({ value, zone }: { value: string; zone: string }) {
  if (!value.trim()) return null;
  const p = parseSchedule(value, clockFormat());
  if (isRefusal(p))
    return (
      <p className="sched-preview sched-bad" role="status">
        {p.error}. Try {p.examples.map((e, i) => <span key={e}>{i ? " or " : ""}<code>{e}</code></span>)}.
      </p>
    );
  const next = nextRuns(p.crons, zone, new Date(), 3);
  return (
    <p className="sched-preview" role="status">
      <b>{p.words}</b>
      <span className="muted"> · {zone}</span>
      {next.length > 0 && <span className="muted"> · next: {next.map((d) => runTime(d.toISOString(), zone)).join("; ")}</span>}
      <span className="muted"> · {p.perDay === 1 ? "1 run a day" : `${p.perDay} runs a day`}</span>
    </p>
  );
}

export function ScheduleField({ value, onChange, zone, label = "When should it run?", examples = true, disabled }: { value: string; onChange: (v: string) => void; zone: string; label?: string; examples?: boolean; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="sched-field">
      <label className="ui-field-label" htmlFor={id}>{label}</label>
      <input id={id} className="ui-input" value={value} disabled={disabled} placeholder="every weekday at 8am" onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      {examples && !value.trim() && (
        <div className="sched-examples">
          {SCHEDULE_EXAMPLES.map((e) => (
            <button key={e} type="button" className="btn" onClick={() => onChange(e)}>{e}</button>
          ))}
        </div>
      )}
      <SchedulePreview value={value} zone={zone} />
    </div>
  );
}
