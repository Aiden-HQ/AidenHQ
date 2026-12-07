// Tasks › Scheduled (#/tasks/scheduled): everything that runs on its own, one row per schedule. Each row: what runs and who
// runs it, its time in words, the next and last run, Run now (the schedule doesn't move), Change time (one English field) and
// Pause. Rows are the board read's `schedules`; saves are live revisions of the schedule's fields.
import { useCallback, useEffect, useState } from "react";
import { HttpStatusError, SignInRequired } from "./kernel";
import { uuid } from "./kernel-chat";
import { opsApi, type ScheduledRow } from "./kernel-ops";
import { useEvents } from "./events";
import { SkeletonLines } from "./Skeleton";
import { cronText } from "./settings-format";
import { clockOpts } from "./util";
import { EmptyState, PageHeader, Tag } from "./ui";
import { DEFAULT_TIME } from "@aidenhq/sdk/schedule";
import { ScheduleField, specFromWords } from "./ScheduleField";
import { cap } from "./format";
import "./settings.css";
import "./modules.css";
import "./library.css";



const at = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", ...clockOpts() });
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
const message = (e: unknown) =>
  e instanceof HttpStatusError && e.code === "stale_base" ? "This schedule changed elsewhere. It now shows the latest." : e instanceof Error ? e.message : String(e);

export function ScheduledView({ onSignIn }: { onSignIn: () => void }) {
  const [rows, setRows] = useState<ScheduledRow[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(
    () => opsApi.schedules().then((r) => (setRows(r.rows), setError("")), (e) => (e instanceof SignInRequired ? onSignIn() : setError(message(e)))),
    [onSignIn],
  );
  useEffect(() => void load(), [load]);
  useEvents(["tasks", "settings"], load);
  const header = <PageHeader title="Scheduled" sub="Everything that runs on its own. Times are in each schedule's time zone." actions={<a className="btn" href="#/agents/library">Browse the library</a>} />;
  return (
    <main className="mods page wide lib">
      {header}
      {!rows ? (
        error ? (
          <EmptyState action={<button className="btn" onClick={() => void load()}>Try again</button>}><strong>Couldn't load what's scheduled.</strong> {error}</EmptyState>
        ) : (
          <div className="sched-rows">{[0, 1, 2].map((i) => <div key={i} className="sched-row"><SkeletonLines lines={2} /></div>)}</div>
        )
      ) : rows.length === 0 ? (
        <EmptyState action={<a className="btn primary" href="#/agents/library">Browse the library</a>}>
          <strong>Nothing is scheduled yet.</strong> Install a recipe, or ask Aiden in your own words: "Every weekday at 9, list my overdue tasks."
        </EmptyState>
      ) : (
        <div className="sched-rows">{rows.map((r) => <ScheduleRow key={r.id} r={r} reload={load} onSignIn={onSignIn} />)}</div>
      )}
    </main>
  );
}

function ScheduleRow({ r, reload, onSignIn }: { r: ScheduledRow; reload: () => Promise<void>; onSignIn: () => void }) {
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
      // The parser here turns the owner's words into cron lines in the schedule's zone; a day-only schedule runs at the default time.
      const typed = specFromWords(text.trim(), r.tz, DEFAULT_TIME);
      if (!typed) throw new Error("That schedule can't be read: see the preview under the field.");
      const crons = typed.crons ?? [];
      if (crons.length !== 1) throw new Error("That needs more than one schedule. Try one rule, like \"every weekday at 9am\".");
      const cron = crons[0]!;
      // The save rides the revision captured when editing began, so a change made elsewhere since is a conflict, not overwritten.
      await opsApi.saveSchedule(r.id, "cron", cron, base);
      setEditing(false);
      return "Saved. The next run follows the new time.";
    });
  return (
    <article className={`sched-row${r.paused ? " paused" : ""}`}>
      <div className="sched-main">
        <h3 className="sched-title">
          {r.task ? <a href={`#/t/${r.task}`}>{r.title}</a> : r.title}
          <Tag>{r.agent.name}</Tag>
          {r.paused && <Tag tone="needs">Paused</Tag>}
        </h3>
        <span className="sched-when">{cap(cronText(r.cron))} · {r.tz}</span>
        <span className="sched-next">{r.paused ? "Paused: it won't run until you resume it." : r.nextRunAt ? `Next run ${at(r.nextRunAt)}` : "No run scheduled"}</span>
      </div>
      <div className="sched-last" aria-label="Last due">
        {r.lastRunAt ? <span className="sched-last-at" title="The last time this schedule came due. A paused schedule skips its slots.">Last due {ago(r.lastRunAt)}</span> : <span className="none">Hasn't come due yet</span>}
      </div>
      <div className="sched-actions">
        <button className="btn sm" disabled={busy || r.paused} onClick={() => void run()}>Run now</button>
        <button className="btn sm" disabled={busy} onClick={() => (setText(""), setBase(r.revs.cron), setEditing(!editing))}>Change time</button>
        <button className="btn sm" disabled={busy} onClick={() => void pause()}>{r.paused ? "Resume" : "Pause"}</button>
      </div>
      {editing && (
        <form className="sched-change" onSubmit={(e) => (e.preventDefault(), text.trim() && void change())}>
          <ScheduleField value={text} onChange={setText} zone={r.tz} defaultTime={DEFAULT_TIME} />
          <div className="sched-change-actions">
            <button className="btn sm" type="button" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn sm primary" disabled={busy || !text.trim()}>Save</button>
          </div>
        </form>
      )}
      {(note || problem) && <p className={`sched-note ${problem ? "st-error" : "muted small"}`} role={problem ? "alert" : "status"}>{problem || note}</p>}
    </article>
  );
}
