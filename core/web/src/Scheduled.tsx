// Tasks › Repeats (#/tasks/scheduled): every task that repeats, the owner's and the ones that come with AidenHQ alike, and
// AidenHQ's own upkeep folded away at the end. One line a task: what runs and who runs it, its time in words, the next run,
// how the last one went, and Run now (the time doesn't move), Change time (one English field), Pause, and Stop repeating for a task
// the owner made. Rows are the board read's `schedules`; saves are live revisions of the schedule's fields.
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
import { agoLabel, errText, inZone } from "./util";
import { Disclosure, EmptyState } from "./ui";
import { ScheduleField, readSchedule } from "./ScheduleField";
import { cap } from "./format";
import { andList, productNames } from "./shared/library-title";
import "./settings.css";
import "./modules.css";
import "./library.css";

const message = (e: unknown) =>
  e instanceof HttpStatusError && e.code === "stale_base" ? "This schedule changed elsewhere. It now shows the latest." : errText(e);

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
                <span>{zone ? `Times are ${zone} time.` : "Each row names its time zone."}</span>
                {more}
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
      <div className="sched-main">
        <h3 className="sched-title">{r.task ? <a href={`#/t/${r.task}`} title={r.title}>{r.title}</a> : <span title={r.title}>{r.title}</span>}</h3>
        {r.builtIn && !r.maintenance && <span className="sched-own">Comes with AidenHQ</span>}
        {failedLast && !r.paused && r.last?.why && <p className="sched-why">{r.last.why.text.slice(0, 160)}</p>}
      </div>
      <div className="sched-facts">
        <span>{r.agent.name}</span>
        <span>{cap(cronText(r.cron))}{r.tz !== zone && ` · ${r.tz}`}</span>
        <span>{!r.paused && (r.nextRunAt ? `Next ${inZone(r.nextRunAt, r.tz)}` : "No next run")}</span>
        <span className={`sched-state${failedLast && !r.paused ? " bad" : ""}`}>
          {r.paused ? "Paused"
          : r.waiting.length > 0 ? <><span title={`It skips each slot until ${waiting} is connected.`}>Waiting for {waiting}</span> · <a href="#/connections">Connect</a></>
          : r.last ? (
            <>
              <span title="The last time this came due.">
                {failedLast ? WORK_STATE.failed : r.last.state === "done" ? "Worked" : r.last.state}
                {r.lastRunAt && ` ${agoLabel(r.lastRunAt)}`}
              </span> · <a href={`#/r/${r.last.run}`}>{failedLast ? "See why" : "Open run"}</a>
            </>
          ) : null}
        </span>
      </div>
      <div className="sched-actions">
        {r.definition && <button className="btn sm ghost" disabled={busy || stale} onClick={() => void stop(r.definition!)}>Stop repeating</button>}
        <button className="btn sm" disabled={busy || r.paused || stale || r.waiting.length > 0} onClick={() => void run()}>Run now</button>
        <button className="btn sm" disabled={busy} aria-expanded={editing} aria-label={`Change when ${r.title} runs`} onClick={() => (setText(r.cron), setBase(r.revs.cron), setEditing(!editing))}>Change time</button>
        <button className="btn sm" disabled={busy} onClick={() => void pause()}>{r.paused ? "Resume" : "Pause"}</button>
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
