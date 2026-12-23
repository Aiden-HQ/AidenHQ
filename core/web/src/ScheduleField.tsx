// "When should it run?": one text field in plain English ("every weekday at 8am"; a five-field cron line still reads). The preview
// says the schedule in words with its time zone and next runs, or why it can't be read with two examples that work. The core
// holds one cron line per schedule, so `cronOf` is what a caller saves: the parsed line, never the typed words.
import { useId } from "react";
import { clockWords } from "../../sdk/src/cron-words";
import { isRefusal, nextRuns, parseSchedule, type Parsed } from "./schedule";
import { clockFormat } from "./time-format";
import { runTime } from "./util";

const EXAMPLES = ["every weekday at 8am", "every Monday at 9:00", "every 2 hours"];
const NEXT = 3;

type Read = { ok: true; cron: string; parsed: Parsed } | { ok: false; error: string; examples: readonly string[] };

/** The kernel's cron aliases, as the five-field lines they stand for (the English parser reads lines, not aliases). */
const ALIASES = new Map(Object.entries({ "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *" }));

/** The cron line the typed words mean, or why they can't be saved (a phrase that needs several lines is refused: a schedule holds one). */
export function readSchedule(text: string, defaultTime?: number): Read {
  const p = parseSchedule(ALIASES.get(text.trim().toLowerCase()) ?? text, clockFormat(), { defaultTime });
  if (isRefusal(p)) {
    // The kernel runs any valid cron line; the 15-minute floor is only the English parser's, so a typed line passes it by.
    const line = text.trim().split(/\s+/);
    if (line.length === 5 && p.error.includes("a schedule runs at most every")) return { ok: true, cron: line.join(" "), parsed: { crons: [line.join(" ")], words: `cron line ${line.join(" ")}`, perDay: 0, minGapMinutes: 0 } };
    return { ok: false, error: p.error, examples: p.examples };
  }
  if (p.crons.length !== 1) return { ok: false, error: "That needs several run times, and a schedule holds one", examples: EXAMPLES.slice(0, 2) };
  return { ok: true, cron: p.crons[0]!, parsed: p };
}

/** Whether the browser knows the zone (a half-typed "Europe/" throws in Intl). */
function knownZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
const runsText = (n: number, daily: boolean) => (daily ? (n === 1 ? "1 run a day" : `${n} runs a day`) : n === 1 ? "1 run on each day it runs" : `${n} runs on each day it runs`);

/** The schedule's words, time zone, next three runs and runs a day, or why it can't be read with two examples that work. */
function SchedulePreview({ value, zone, defaultTime }: { value: string; zone: string; defaultTime?: number }) {
  if (!value.trim()) return null;
  if (!knownZone(zone)) return <p className="sched-preview sched-bad" role="status">"{zone}" isn't a time zone: use a name like Europe/London.</p>;
  const r = readSchedule(value, defaultTime);
  if (!r.ok)
    return (
      <p className="sched-preview sched-bad" role="status">
        {r.error.replace(/[.\s]+$/, "")}. Try {r.examples.map((e, i) => <span key={e}>{i ? " or " : ""}<code>{e}</code></span>)}.
      </p>
    );
  const next = nextRuns([r.cron], zone, new Date(), NEXT);
  const assumed = defaultTime !== undefined && !readSchedule(value).ok;
  return (
    <p className="sched-preview" role="status">
      <b>{r.parsed.words}</b>
      {assumed && <span className="muted"> · no time given, so {clockWords(Math.floor(defaultTime! / 60), defaultTime! % 60, clockFormat())}</span>}
      <span className="muted"> · {zone}</span>
      {next.length > 0 && <span className="muted"> · next: {next.map((d) => runTime(d.toISOString(), zone)).join("; ")}</span>}
      {r.parsed.perDay > 0 && <span className="muted"> · {runsText(r.parsed.perDay, r.cron.split(" ").slice(2).join(" ") === "* * *")}</span>}
    </p>
  );
}

export function ScheduleField({ value, onChange, zone, label = "When should it run?", disabled, defaultTime }: { value: string; onChange: (v: string) => void; zone: string; label?: string; disabled?: boolean; defaultTime?: number }) {
  const id = useId();
  return (
    <div className="sched-field">
      <label className="ui-field-label" htmlFor={id}>{label}</label>
      <input id={id} className="ui-input" value={value} disabled={disabled} placeholder="every weekday at 8am" onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      {!value.trim() && !disabled && (
        <div className="sched-examples">
          {EXAMPLES.map((e) => <button key={e} type="button" className="btn" onClick={() => onChange(e)}>{e}</button>)}
        </div>
      )}
      <SchedulePreview value={value} zone={zone} defaultTime={defaultTime} />
    </div>
  );
}
