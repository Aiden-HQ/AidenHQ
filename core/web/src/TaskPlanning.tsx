// The task page's planning controls for a task the owner holds: Move to a column, and Bring back (a day and a column, or clear
// it). Both are one plan write each (tasksApi.plan), the same one a drag or a key makes.
import { useRef, useState } from "react";
import { Popover } from "./components";
import { BUCKETS, BUCKET_NAMES, tasksApi, type Board, type Bucket, type IssueView } from "./kernel-tasks";
import type { TasksState, Toast } from "./tasks-state";
import { Button, buttonClass } from "./ui";
import { Icon } from "./ui/icons";
import { dayDate, todayIn } from "./util";

/** A menu of the five columns; the task's own is ticked. */
export function MoveMenu({ issue, t, onMoved }: { issue: IssueView; t: TasksState; onMoved: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <div className={`menu-wrap${open ? " open" : ""}`}>
      <button ref={ref} type="button" className={buttonClass()} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {issue.bucket ? `In ${BUCKET_NAMES[issue.bucket]}` : "Move to"} <Icon name="chevron" size={12} />
      </button>
      {open && (
        <Popover anchor={ref.current} onClose={() => setOpen(false)}>
          {BUCKETS.map((b) => (
            <button key={b} type="button" role="menuitem" disabled={b === issue.bucket} onClick={() => (setOpen(false), void t.actions.move(issue, b).then(onMoved))}>
              <span>{BUCKET_NAMES[b]}</span>
              {b === issue.bucket && <Icon name="check" size={14} />}
            </button>
          ))}
        </Popover>
      )}
    </div>
  );
}

/** Put the task back on top of a column on a day, or clear the day it waits for. */
export function BringBack({ issue, board, busy, toast, onDone }: { issue: IssueView; board: Board; busy: boolean; toast: Toast; onDone: () => void }) {
  const [date, setDate] = useState("");
  const [bucket, setBucket] = useState<Bucket>("today");
  const [working, setWorking] = useState(false);
  const today = todayIn(board.timezone);
  const save = async (plan: { bucket: Bucket; planOn: string } | { planOn: null }, said: string) => {
    setWorking(true);
    try {
      await tasksApi.plan(issue.id, plan);
      toast(said);
      setDate("");
      onDone();
    } catch (e) {
      toast(`Couldn't schedule: ${(e as Error).message}`);
    } finally {
      setWorking(false);
    }
  };
  if (issue.scheduled)
    return (
      <section className="tk-area tp-bring">
        <h3>Bring back</h3>
        <p>On top of {BUCKET_NAMES[issue.scheduled.bucket]} on <b>{dayDate(issue.scheduled.date)}</b></p>
        <div className="tk-acts"><Button disabled={busy || working} onClick={() => void save({ planOn: null }, "No longer scheduled")}>Clear</Button></div>
      </section>
    );
  return (
    <section className="tk-area tp-bring">
      <h3>Bring back</h3>
      <div className="tp-sub">
        <input type="date" min={today} value={date} aria-label="Day" onChange={(e) => setDate(e.target.value)} />
        <label className="tk-sel">
          <select aria-label="Column" value={bucket} onChange={(e) => setBucket(e.target.value as Bucket)}>
            {BUCKETS.filter((b) => b !== "triage").map((b) => <option key={b} value={b}>{BUCKET_NAMES[b]}</option>)}
          </select>
          <Icon name="chevron" size={12} />
        </label>
        <Button size="sm" disabled={busy || working || !date} onClick={() => void save({ bucket, planOn: date }, `Back on top of ${BUCKET_NAMES[bucket]} on ${dayDate(date)}`)}>Schedule</Button>
      </div>
    </section>
  );
}
