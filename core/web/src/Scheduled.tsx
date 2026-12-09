// Tasks › Scheduled (#/tasks/scheduled): everything that runs on its own, one row per schedule. Each row: what runs and who
// runs it, its time in words, the next and last run, Run now (the schedule doesn't move), Change time (one English field) and
// Pause. Rows are the board read's `schedules`; saves are live revisions of the schedule's fields.
import { useState } from "react";
import { HttpStatusError, SignInRequired } from "./kernel";
import { uuid } from "./kernel-chat";
import { opsApi, type ScheduledRow } from "./kernel-ops";
import { QUERIES, useQuery } from "./queries";
import { QueryPage } from "./QueryPage";
import { useEvents } from "./events";
import { SkeletonLines } from "./Skeleton";
import { cronText } from "./settings-format";
import { agoLabel, runTime } from "./util";
import { EmptyState, PageHeader, Tag } from "./ui";
import { ScheduleField, readSchedule } from "./ScheduleField";
import { cap } from "./format";
import { displayName } from "./connection-groups";
import "./settings.css";
import "./modules.css";
import "./library.css";

/** The run's time in the schedule's own zone; a zone this browser doesn't know shows as UTC, labelled. */
const inZone = (iso: string, tz: string) => {
  try {
    return runTime(iso, tz);
  } catch {
    return `${runTime(iso, "UTC")} UTC`;
  }
};
const message = (e: unknown) =>
  e instanceof HttpStatusError && e.code === "stale_base" ? "This schedule changed elsewhere. It now shows the latest." : e instanceof Error ? e.message : String(e);

export function ScheduledView({ onSignIn }: { onSignIn: () => void }) {
  const q = useQuery(QUERIES.board, onSignIn);
  useEvents(["tasks", "settings"], q.reload);
  const header = <PageHeader title="Scheduled" sub="Everything that runs on its own. Times are in each schedule's time zone." actions={<a className="btn" href="#/agents/library">Browse the library</a>} />;
  const loading = <div className="sched-rows">{[0, 1, 2].map((i) => <div key={i} className="sched-row"><SkeletonLines lines={2} /></div>)}</div>;
  return (
    <QueryPage q={q} what="what's scheduled" label="Scheduled" className="mods lib" header={header} skeleton={loading}>
      {({ schedules: rows }) =>
        rows.length === 0 ? (
          <EmptyState action={<a className="btn primary" href="#/agents/library">Browse the library</a>}>
            <strong>Nothing is scheduled yet.</strong> Install a recipe, or ask Aiden in your own words: "Every weekday at 9, list my overdue tasks."
          </EmptyState>
        ) : (
          <div className="sched-rows">{rows.map((r) => <ScheduleRow key={r.id} r={r} stale={q.stale} reload={q.reload} onSignIn={onSignIn} />)}</div>
        )
      }
    </QueryPage>
  );
}

function ScheduleRow({ r, stale, reload, onSignIn }: { r: ScheduledRow; stale: boolean; reload: () => Promise<void>; onSignIn: () => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState("");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  // The cron revision the row showed when editing began: a change saved elsewhere since refreshes the row but not this base.
  const [base, setBase] = useState(0);
  // One id per Run now press, kept until it succeeds, so a retry after a dropped answer starts the same single task.
  const [request, setRequest] = useState<string | null>(null);
  const act = async (f: () => Promise<string | void>) => {
    setBusy(true);
    setProblem("");
    setNote("");
    try {
      const done = await f();
      if (done) setNote(done);
      await reload();
    } catch (e) {
      if (e instanceof SignInRequired) onSignIn();
      else {
        setProblem(message(e));
        if (e instanceof HttpStatusError && e.code === "stale_base") await reload();
      }
    } finally {
      setBusy(false);
    }
  };
  const run = () =>
    act(async () => {
      const id = request ?? uuid();
      setRequest(id);
      await opsApi.runNow(r.id, id);
      setRequest(null);
      return "Started. The result arrives as a message.";
    });
  const pause = () => act(async () => void (await opsApi.saveSchedule(r.id, "paused", !r.paused, r.revs.paused)));
  const change = () =>
    act(async () => {
      const read = readSchedule(text);
      if (!read.ok) throw new Error(`${read.error}. Try "${read.examples[0]}".`);
      const cron = read.cron;
      // The save rides the revision captured when editing began, so a change made elsewhere since is a conflict, not overwritten.
      await opsApi.saveSchedule(r.id, "cron", cron, base);
      setEditing(false);
      return "Saved. The next run follows the new time.";
    });
  const failedLast = r.last?.state === "failed" || r.last?.state === "refused";
  return (
    <article className={`sched-row${r.paused ? " paused" : ""}${failedLast ? " failed" : ""}`}>
      <div className="sched-main">
        <h3 className="sched-title">
          {r.task ? <a href={`#/t/${r.task}`}>{r.title}</a> : r.title}
          <Tag>{r.agent.name}</Tag>
          {r.paused && <Tag tone="needs">Paused</Tag>}
        </h3>
        <span className="sched-when">{cap(cronText(r.cron))} · {r.tz}</span>
        {r.waiting.length > 0 && <span className="sched-waiting">Waiting for {r.waiting.map(displayName).join(", ")}: it skips each slot until then. <a href="#/connections">Connect</a></span>}
        <span className="sched-next">{r.paused ? "Paused: it won't run until you resume it." : r.nextRunAt ? `Next run ${inZone(r.nextRunAt, r.tz)}` : "No run scheduled"}</span>
      </div>
      <div className="sched-last" aria-label="Last due">
        {r.lastRunAt ? <span className="sched-last-at" title="The last time this schedule came due. A paused schedule skips its slots.">Last due {agoLabel(r.lastRunAt)}</span> : <span className="none">Hasn't come due yet</span>}
        {r.last && (
          <span className={`sched-result${failedLast ? " bad" : ""}`}>
            {failedLast ? "Failed" : r.last.state === "done" ? "Worked" : r.last.state}
            {failedLast && r.last.why ? `: ${r.last.why.text.slice(0, 120)}` : ""} · <a href={`#/r/${r.last.run}`}>{failedLast ? "See why" : "Open run"}</a>
          </span>
        )}
      </div>
      <div className="sched-actions">
        <button className="btn sm" disabled={busy || r.paused || stale} onClick={() => void run()}>Run now</button>
        <button className="btn sm" disabled={busy} onClick={() => (setText(r.cron), setBase(r.revs.cron), setEditing(!editing))}>Change time</button>
        <button className="btn sm" disabled={busy} onClick={() => void pause()}>{r.paused ? "Resume" : "Pause"}</button>
      </div>
      {editing && (
        <form className="sched-change" onSubmit={(e) => (e.preventDefault(), readSchedule(text).ok && void change())}>
          <ScheduleField value={text} onChange={setText} zone={r.tz} />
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
