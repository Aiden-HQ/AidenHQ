// A task's Repeats section on the task page: set once in plain English (for a task you hold, with the teammate that runs each
// copy); once set, Run now, Pause or Resume, and Stop repeating. Its time is changed in Scheduled. Every write goes through the
// page's `run`, which reports a failure and reads the task again.
import { useRef, useState } from "react";
import { uuid } from "./kernel-chat";
import { opsApi } from "./kernel-ops";
import { scheduleChange, settingsApi } from "./kernel-settings";
import { tasksApi, type Board, type IssueView } from "./kernel-tasks";
import { assignable, shortName } from "./own-tasks";
import { ScheduleField, readSchedule } from "./ScheduleField";
import { cronText } from "./settings-format";
import { Button } from "./ui";
import { Icon } from "./ui/icons";
import { when } from "./util";

type Run = (what: string, f: () => Promise<unknown>, said?: string) => Promise<boolean>;

export function Repeats({ issue, board, busy, run }: { issue: IssueView; board: Board; busy: boolean; run: Run }) {
  const [editing, setEditing] = useState(false);
  // One id per click until it succeeds: a retry after a lost response is the same request, not a second run.
  const request = useRef<string>(undefined);
  const [text, setText] = useState("");
  const agents = board.assignees.filter((a) => a.kind === "agent");
  const [by, setBy] = useState(agents[0]?.key ?? "");
  const mine = issue.assignee === "me";
  const r = issue.recurring;
  if (r) {
    const row = board.schedules.find((s) => s.id === r.schedule);
    return (
      <section className="tk-area">
        <h3>Repeats</h3>
        <p>{cronText(r.cron)} · {r.tz}{r.paused ? " · paused" : r.nextRunAt ? ` · next ${when(r.nextRunAt)}` : ""}</p>
        <div className="tk-acts">
          <Button disabled={busy || r.paused || !row} onClick={() => void run("run", async () => { request.current ??= uuid(); await opsApi.runNow(r.schedule, request.current); request.current = undefined; }, "Started. The result arrives as a message.")}>Run now</Button>
          <Button disabled={busy || !row} onClick={() => row && void run("pause", () => settingsApi.save([scheduleChange(row.id, "paused", !r.paused, row.revs.paused)]), r.paused ? "Resumed" : "Paused")}>{r.paused ? "Resume" : "Pause"}</Button>
          {r.definition && <Button disabled={busy} onClick={() => void run("stop", async () => { if (!(await tasksApi.stopRecurring(issue.id)).stopped) throw new Error("it already stopped repeating"); }, `${issue.identifier} no longer repeats`)}>Stop repeating</Button>}
          <a className="btn" href="#/tasks/scheduled">Change time</a>
        </div>
      </section>
    );
  }
  if (!assignable(issue) || (mine && !agents.length)) return null;
  if (!editing) return <Button disabled={busy} onClick={() => setEditing(true)}>Make it repeat…</Button>;
  const read = readSchedule(text);
  return (
    <section className="tk-area">
      <h3>Repeats</h3>
      <ScheduleField value={text} onChange={setText} zone={board.timezone} />
      {mine && (
        <label className="tk-sel tp-by">
          <select aria-label="Who runs each copy" value={by} onChange={(e) => setBy(e.target.value)}>
            {agents.map((a) => <option key={a.key} value={a.key}>{shortName(a)} runs it</option>)}
          </select>
          <Icon name="chevron" size={12} />
        </label>
      )}
      <div className="tk-acts">
        <Button variant="primary" disabled={busy || !read.ok} onClick={() => read.ok && void run("save", () => tasksApi.recurring(issue.id, read.cron, board.timezone, mine ? by : undefined), "Repeats saved").then((ok) => ok && setEditing(false))}>Save</Button>
        <Button onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </section>
  );
}
