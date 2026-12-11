// The task page's planning controls for a task the owner holds: Move to a column, and Bring back (hold it until a day, or clear
// the day). Both are one plan write each (tasksApi.plan), the same one a drag or a key makes.
import { useRef, useState } from "react";
import { Popover } from "./components";
import { BUCKETS, BUCKET_NAMES, tasksApi, type Board, type IssueView } from "./kernel-tasks";
import type { TasksState } from "./tasks-state";
import { parkOf } from "./own-tasks";
import { Button, buttonClass } from "./ui";
import { Icon } from "./ui/icons";
import { dayDate, todayIn } from "./util";
import { toast } from "./toast";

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

/** Hold the task until a day (it comes back in Today that morning), or clear the day it waits for. */
export function BringBack({ issue, board, busy, onDone }: { issue: IssueView; board: Board; busy: boolean; onDone: () => void }) {
  const [date, setDate] = useState("");
  const [working, setWorking] = useState(false);
  const today = todayIn(board.timezone);
  const save = async (planOn: string | null, said: string) => {
    setWorking(true);
    try {
      // A day ahead parks the task in the column that day falls in (as Later does), so it leaves New and Today until then.
      await tasksApi.plan(issue.id, planOn ? { planOn, bucket: parkOf(today, planOn) } : { planOn: null });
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
        <p>Back in Today on <b>{dayDate(issue.scheduled.date)}</b></p>
        <div className="tk-acts"><Button disabled={busy || working} onClick={() => void save(null, "No longer scheduled")}>Clear</Button></div>
      </section>
    );
  return (
    <section className="tk-area tp-bring">
      <h3>Bring back</h3>
      <div className="tp-sub">
        <input type="date" min={today} value={date} aria-label="Day" onChange={(e) => setDate(e.target.value)} />
        <Button size="sm" disabled={busy || working || !date} onClick={() => void save(date, `Back in Today on ${dayDate(date)}`)}>Schedule</Button>
      </div>
    </section>
  );
}
