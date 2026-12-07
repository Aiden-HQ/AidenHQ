// Today's brief (#/brief, the `b` key): the open task the board module's daily brief wrote, read in a drawer. Mark read
// closes that task. It reads `Home.brief`; the task's own words come from the task.
import { useEffect, useState } from "react";
import { SignInRequired } from "./kernel";
import { tasksApi, type IssueView } from "./kernel-tasks";
import { Markdown } from "./markdown";
import { Bone } from "./Skeleton";
import { Button, RowDrawer } from "./ui";

/** `onRead`: runs once the task is closed (the page reloads what it shows); `toast` says a failure. */
export function BriefDrawer({ brief, onClose, onRead, onSignIn, toast }: { brief: { task: string; identifier: string }; onClose: () => void; onRead: () => void; onSignIn: () => void; toast: (text: string) => void }) {
  const [task, setTask] = useState<IssueView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    tasksApi.task(brief.task).then(
      (t) => live && setTask(t),
      (e) => (e instanceof SignInRequired ? onSignIn() : live && setTask(null)),
    );
    return () => void (live = false);
  }, [brief.task, onSignIn]);
  const markRead = () => {
    setBusy(true);
    tasksApi.close(brief.task, "done").then(
      () => (onClose(), onRead()),
      (e: Error) => (setBusy(false), e instanceof SignInRequired ? onSignIn() : toast(`Couldn't mark it read: ${e.message}`)),
    );
  };
  const head = (
    <>
      <span className="ident">{brief.identifier}</span>
      <Button variant="primary" disabled={busy || !task} onClick={markRead}>Mark read</Button>
    </>
  );
  return (
    <RowDrawer rowId={`brief:${brief.task}`} className="brief" onClose={onClose} head={head}>
      {task === undefined ? <Bone h={160} /> : task === null ? <p className="muted">Couldn't open the brief. Try again in a moment.</p> : <Markdown text={task.description} prefix={task.identifier.replace(/-\d+$/, "")} className="brief-md" />}
    </RowDrawer>
  );
}
