// Tasks › Repeats (#/tasks/scheduled): every task that repeats, the owner's and the ones that come with AidenHQ alike, and
// AidenHQ's own upkeep folded away at the end. One line a task: what runs and who runs it, its time in words, the next run,
// how the last one went, under column names. The time is the button that changes it (one English field). Run now (the time doesn't
// move) and Pause on the row; Stop repeating, for a task the owner made, under "…". Rows are the board read's `schedules`; saves are live revisions of the schedule's fields.
import { useState } from "react";
import { HttpStatusError } from "./kernel";
import { opsApi, type ScheduledRow } from "./kernel-ops";
import { scheduleChange, settingsApi } from "./kernel-settings";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { QueryPage } from "./QueryPage";
import { SkeletonLines } from "./Skeleton";
import { cronText } from "./settings-format";
import { tasksApi } from "./kernel-tasks";
import { WORK_STATE } from "../../sdk/src/state-names";
import { agoLabel, clockOpts, errText, inZone, todayIn } from "./util";
import { Button, Disclosure, EmptyState, Menu } from "./ui";
import { ScheduleField, readSchedule } from "./ScheduleField";
import { cap } from "./format";
import { andList, productNames } from "./shared/library-title";
import "./settings.css";
import "./modules.css";
import "./library.css";

const message = (e: unknown) =>
  e instanceof HttpStatusError && e.code === "stale_base" ? "This schedule changed elsewhere. It now shows the latest." : errText(e);

/** The next run as the owner says it: "Tomorrow 9:00 AM", "Fri 4:00 PM", further off the date. */
function nextWords(iso: string, tz: string): string {
  try {
    const at = new Date(iso);
    const days = Math.round((Date.parse(todayIn(tz, at)) - Date.parse(todayIn(tz))) / 86_400_000);
    const clock = at.toLocaleTimeString(undefined, { ...clockOpts(), timeZone: tz });
    if (days === 0) return `Today ${clock}`;
    if (days === 1) return `Tomorrow ${clock}`;
    if (days > 1 && days < 7) return `${at.toLocaleDateString(undefined, { weekday: "short", timeZone: tz })} ${clock}`;
    return `${at.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: tz })}, ${clock}`;
  } catch {
    return inZone(iso, tz);
  }
}

export function RepeatsView() {
  const q = useQuery(QUERIES.board);
  const conns = useQuery(QUERIES.connections).data;
  const tiles = conns ? [...conns.tiles, ...conns.added] : [];
  const loading = <div className="sched-rows">{[0, 1, 2].map((i) => <div key={i} className="sched-row"><SkeletonLines lines={1} /></div>)}</div>;
  const more = <a className="quiet-link" href="#/agents/add">Add more</a>;
  return (
    <QueryPage q={q} what="what repeats" label="Repeats" className="mods lib" header={null} skeleton={loading}>
      {({ schedules: rows }) => {
        if (!rows.length)
          return (
            <EmptyState action={<a className="btn primary" href="#/agents/add">Add one</a>}>
              <strong>Nothing repeats yet.</strong> Ask Aiden in your own words: "Every weekday at 9, list my overdue tasks."
            </EmptyState>
          );
        // One zone for everything is said once; one in another zone says its own.
        const zones = [...new Set(rows.map((r) => r.tz))];
        const zone = zones.length === 1 ? zones[0] : undefined;
        const yours = rows.filter((r) => !r.maintenance);
        const upkeep = rows.filter((r) => r.maintenance);
        const list = (of: ScheduledRow[]) => of.map((r) => <ScheduleRow key={r.id} r={r} waiting={andList(productNames(r.waiting, tiles))} zone={zone} stale={q.stale} reload={q.reload} />);
        return (
          <>
            <div className="sched-rows">
              <div className="rep-head">
                <span className="rep-col">Task</span>
                <span className="rep-col">Agent</span>
                <span className="rep-col">Repeats</span>
                <span className="rep-col">Next</span>
                <span className="rep-col">Last run</span>
                <span className="rep-tools">{zone && <span>Times in {zone}</span>}{more}</span>
              </div>
              {yours.length ? list(yours) : <p className="rep-none">Nothing of yours repeats. Ask Aiden to do something every week.</p>}
            </div>
            {upkeep.length > 0 && <Disclosure summary={`Upkeep AidenHQ does for itself (${upkeep.length})`}><div className="sched-rows">{list(upkeep)}</div></Disclosure>}
          </>
        );
      }}
    </QueryPage>
  );
}

function ScheduleRow({ r, waiting, zone, stale, reload }: { r: ScheduledRow; waiting: string; zone: string | undefined; stale: boolean; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState("");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  // The cron revision the row showed when editing began: a change saved elsewhere since refreshes the row but not this base.
  const [base, setBase] = useState(0);
  const act = async (f: () => Promise<string | void>) => {
    setBusy(true);
    setProblem("");
    setNote("");
    try {
      const done = await f();
      if (done) setNote(done);
      await reload();
    } catch (e) {
      {
        setProblem(message(e));
        if (e instanceof HttpStatusError && e.code === "stale_base") await reload();
      }
    } finally {
      setBusy(false);
    }
  };
  const run = () =>
    act(async () => {
      await opsApi.runNow(r.id);
      return "Started. The result arrives as a message.";
    });
  const save = (field: "paused" | "cron", value: unknown, base: number) => settingsApi.save([scheduleChange(r.id, field, value, base)]);
  const pause = () => act(async () => void (await save("paused", !r.paused, r.revs.paused)));
  const change = () =>
    act(async () => {
      const read = readSchedule(text);
      if (!read.ok) throw new Error(`${read.error}. Try "${read.examples[0]}".`);
      const cron = read.cron;
      // The save rides the revision captured when editing began, so a change made elsewhere since is a conflict, not overwritten.
      await save("cron", cron, base);
      setEditing(false);
      return "Saved. The next run follows the new time.";
    });
  const stop = (definition: string) => act(async () => void (await tasksApi.stopRecurring(definition)));
  const failedLast = r.last?.state === "failed" || r.last?.state === "refused";
  return (
    <article className={`sched-row${r.paused ? " paused" : ""}${failedLast ? " failed" : ""}`}>
      <div className="sched-name">
        <div className="sched-main">
          <h3 className="sched-title">{r.task ? <a href={`#/t/${r.task}`} title={r.title}>{r.title}</a> : <span title={r.title}>{r.title}</span>}</h3>
          {r.builtIn && !r.maintenance && <span className="sched-own">Comes with AidenHQ</span>}
        </div>
        {failedLast && !r.paused && r.last?.why && <p className="sched-why">{r.last.why.text.slice(0, 160)}</p>}
      </div>
      <div className="sched-facts">
        <span className="sched-agent">{r.agent.name}</span>
        <span>
          <button type="button" className="sched-time" title="Change time" disabled={busy} aria-expanded={editing} aria-label={`Change time: ${cap(cronText(r.cron))}, ${r.title}`} onClick={() => (setText(r.cron), setBase(r.revs.cron), setEditing(!editing))}>
            {cap(cronText(r.cron))}{r.tz !== zone && ` · ${r.tz}`}
          </button>
        </span>
        <span className="sched-next" title={r.nextRunAt && !r.paused ? inZone(r.nextRunAt, r.tz) : undefined}>{!r.paused && (r.nextRunAt ? nextWords(r.nextRunAt, r.tz) : "No next run")}</span>
      </div>
      <span className={`sched-state${failedLast && !r.paused ? " bad" : ""}`}>
        {r.paused ? "Paused"
        : r.waiting.length > 0 ? <><span title={`It skips each slot until ${waiting} is connected.`}>Waiting for {waiting}</span> · <a href="#/connections">Connect</a></>
        : r.last ? (
          <a href={`#/r/${r.last.run}`} title={failedLast ? "See why" : "Open the run"}>
            {failedLast ? WORK_STATE.failed : r.last.state === "done" ? "Worked" : r.last.state}
            {r.lastRunAt && ` ${agoLabel(r.lastRunAt)}`}
          </a>
        ) : "Not run yet"}
      </span>
      <div className="sched-actions">
        <Button size="sm" variant="quiet" disabled={busy || r.paused || stale || r.waiting.length > 0} onClick={() => void run()}>Run now</Button>
        <Button size="sm" variant="quiet" disabled={busy} onClick={() => void pause()}>{r.paused ? "Resume" : "Pause"}</Button>
        <span className="sched-more">{r.definition && <Menu label={`More for ${r.title}`} items={[{ label: "Stop repeating", danger: true, onSelect: () => void (busy || stale ? undefined : stop(r.definition!)) }]} />}</span>
      </div>
      {editing && (
        <form className="sched-change" onSubmit={(e) => (e.preventDefault(), readSchedule(text).ok && void change())}>
          <ScheduleField value={text} onChange={setText} zone={r.tz} disabled={busy} />
          <div className="sched-change-actions">
            <button className="btn sm" type="button" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn sm primary" disabled={busy || !readSchedule(text).ok}>Save</button>
          </div>
        </form>
      )}
      {(note || problem) && <p className={`sched-note ${problem ? "st-error" : "muted small"}`} role={problem ? "alert" : "status"}>{problem || note}</p>}
    </article>
  );
}
