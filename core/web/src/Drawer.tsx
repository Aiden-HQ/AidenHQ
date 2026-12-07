// The task page (#/t/<id or identifier>): a task's actions, facts, description, sub-tasks, the cards waiting on it, files, its
// repeat, attempts and the thread with a comment box. Over the page it was opened from; Escape or the close button goes back.
import { useCallback, useEffect, useRef, useState } from "react";
import { ApprovalCard } from "./ApprovalCard";
import { AssignPicker } from "./AssignPicker";
import { AssignTrigger } from "./AssignTrigger";
import { CloseIcon } from "./components";
import { useEvents } from "./events";
import { BUCKETS, numberOf, prefixOf, tasksApi, type Board, type IssueView, type TaskPlan } from "./kernel-tasks";
import { assignable, personOf, shortName } from "./own-tasks";
import { ScheduleField } from "./ScheduleField";
import { SideChat } from "./SideChat";
import { TaskEdit } from "./TaskEdit";
import { cronText } from "./settings-format";
import { LaterButton, MergeButton, TaskBody } from "./Tasks";
import type { TasksState, Toast } from "./tasks-state";
import { Button } from "./ui";
import { Icon } from "./ui/icons";
import { ago, dayDate, fileSize, when } from "./util";

const MAX_FILE = 25 * 1024 * 1024;

export function TaskPage({ refId, t, onClose, onSignIn, toast, mobile }: { refId: string; t: TasksState; onClose: () => void; onSignIn: () => void; toast: Toast; mobile: boolean }) {
  const [issue, setIssue] = useState<IssueView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [assign, setAssign] = useState<HTMLElement | null>(null);
  const [editing, setEditing] = useState(false);
  // A task the board holds is read by its id at once (an old link's prefix matches by number: an imported task keeps its number);
  // any other reference is looked up first, under this board's prefix.
  const prefix = prefixOf(t.board);
  const n = numberOf(refId);
  const known = t.board ? [...BUCKETS.flatMap((b) => t.board!.buckets[b]), ...t.board.work, ...t.board.done].find((c) => c.id === refId || c.identifier === refId || (n !== undefined && numberOf(c.identifier) === n))?.id : undefined;
  const load = useCallback(() => (known ? tasksApi.task(known) : tasksApi.find(refId, prefix)).then((v) => (setIssue(v), setError("")), (e: Error) => setError(e.message)), [refId, known, prefix]);
  useEffect(() => void load(), [load]);
  // The task's own events, and its sub-tasks': a child's change names the child, and the list here is the parent's.
  useEvents(["tasks", "approvals"], load, issue ? [issue.id, ...issue.children.map((c) => c.id)] : undefined);
  // Opening a task reads it: its unread mark goes.
  const id = issue?.id;
  useEffect(() => void (id && tasksApi.read(id).catch(() => {})), [id]);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open], .popover, .ap-scrim")) return;
      const el = e.target as HTMLElement;
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return el.blur();
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const board = t.board;
  /** True once `f` succeeded: a form keeps what was typed when it failed. */
  const run = async (what: string, f: () => Promise<unknown>, said?: string) => {
    setBusy(true);
    try {
      await f();
      if (said) toast(said);
      await load();
      void t.reload();
      return true;
    } catch (e) {
      toast(`Couldn't ${what}: ${(e as Error).message}`);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const open = !!issue && assignable(issue);
  const owner = issue && board ? personOf(board.assignees, issue.assignee, issue.assigneeName) : undefined;
  const failed = !!issue && !!board?.work.find((c) => c.id === issue.id)?.failed;
  const mine = issue?.assignee === "me";
  return (
    <div className="drawer-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside ref={ref} tabIndex={-1} className="drawer task-drawer tp-page" role="dialog" aria-label={issue?.title ?? "Task"}>
        <header className="drawer-head">
          <span className="ident" title="The task's reference">{issue?.identifier ?? refId}</span>
          <span className="spacer" />
          {issue && open && (
            <>
              <Button variant="primary" disabled={busy} onClick={() => void run("update", () => tasksApi.close(issue.id, "done"), "Done")}><Icon name="check" size={14} /> Done</Button>
              {mine && board && <LaterButton card={issue} t={t} board={board} />}
              {mine && board && <MergeButton card={issue} targets={BUCKETS.flatMap((b) => board.buckets[b])} onPick={(into) => void t.actions.merge(issue, into).then(onClose)} />}
              {failed && <Button disabled={busy} onClick={() => void run("retry", () => tasksApi.retry(issue.id), "Trying again")}>Try again</Button>}
              {issue.lane === "working" && <Button variant="danger" disabled={busy} onClick={() => void run("stop", () => tasksApi.stop(issue.id), "Stopped")}>Stop</Button>}
              {!editing && <Button disabled={busy} onClick={() => setEditing(true)}>Edit</Button>}
              <Button disabled={busy} onClick={() => void run("dismiss", () => tasksApi.close(issue.id, "cancelled"), "Dismissed")}>Dismiss</Button>
            </>
          )}
          {issue && !open && !issue.mergedInto && <Button disabled={busy} onClick={() => void run("reopen", () => tasksApi.reopen(issue.id), "Reopened")}>Reopen</Button>}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><CloseIcon /></button>
        </header>
        <div className="drawer-scroll">
          {error && <p className="alert">{error}</p>}
          {!issue && !error && <p className="drawer-loading">Loading…</p>}
          {issue && (
            <div className="tk-d">
              {editing ? (
                <TaskEdit key={issue.id} issue={issue} projects={board?.projects ?? []} busy={busy} save={(e) => run("save", () => tasksApi.edit(issue.id, e), "Saved")} cancel={() => setEditing(false)} onSignIn={onSignIn} />
              ) : (
                <h2 className="tk-title">{issue.title}</h2>
              )}
              {issue.asideOf && <p className="tk-dwait calm">A side chat about <a href={`#/t/${issue.asideOf.id}`}>{issue.asideOf.title}</a></p>}
              {issue.mergedInto && <p className="tk-dwait calm">Merged into <a href={`#/t/${issue.mergedInto.identifier}`}>{issue.mergedInto.title}</a></p>}
              {issue.waiting?.toOwner && <p className="tk-dwait">{issue.waiting.kind === "decision" ? "A card waits on you" : issue.waiting.kind === "delivery" ? "Did it arrive? Say on Home" : "Waiting on your reply"} · {ago(issue.waiting.since)}</p>}
              <dl className="tk-fields">
                <div><dt>Assignee</dt><dd>{owner && open ? <AssignTrigger who={owner} open={!!assign} label={`Reassign, now ${shortName(owner)}`} onOpen={setAssign} /> : owner ? shortName(owner) : "Nobody"}</dd></div>
                {issue.scheduled && <div><dt>Planned</dt><dd>{dayDate(issue.scheduled.date)}</dd></div>}
                <div><dt>Created</dt><dd>{when(issue.createdAt)}</dd></div>
                {issue.lines.map((l) => <div key={l.id} className="tk-line-row"><dt>{l.label}</dt><dd className={l.tone ? `tk-line ${l.tone}` : undefined}>{l.text}</dd></div>)}
              </dl>
              {open && <Fields issue={issue} busy={busy} plan={(p) => run("save", () => tasksApi.plan(issue.id, p), "Saved")} />}
              {issue.decisions.length > 0 && (
                <section className="tk-area">
                  <h3>Waiting on your decision</h3>
                  <ul className="approval-list">{issue.decisions.map((d) => <ApprovalCard key={d.id} d={d} open={(task) => (location.hash = `#/t/${task}`)} inline unfold />)}</ul>
                </section>
              )}
              {issue.assignee !== "me" && issue.assignee && board && <Repeats issue={issue} zone={board.timezone} busy={busy} save={(cron, tz) => run("save", () => tasksApi.recurring(issue.id, cron, tz), "Repeats saved")} />}
              {open && board && <SubTask issue={issue} board={board} busy={busy} add={(title, to) => run("add", () => tasksApi.create({ title, assignee: to, parent: issue.id }), "Sub-task added")} />}
              <Files issue={issue} busy={busy} attach={(f) => run("attach", () => tasksApi.attach(issue.id, f), `Attached ${f.name}`)} />
              {issue.attempts.length > 0 && (
                <section className="tk-area">
                  <h3>Runs</h3>
                  <ul className="tk-runs">
                    {issue.attempts.map((a) => (
                      <li key={a.id}>
                        <a href={`#/r/${a.id}`}>{a.agent}</a> <span className={a.state === "failed" ? "bad" : undefined}>{a.state}</span> <small>{ago(a.startedAt)}</small>
                        {a.why && <small className="tk-why">{a.why}</small>}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {!issue.asideOf && <SideChat key={issue.id} issue={issue} mobile={mobile} go={(h) => (location.hash = h)} onSignIn={onSignIn} toast={toast} onChanged={() => void load()} />}
              <TaskBody issue={issue} prefix={prefixOf(board)} toast={toast} onChanged={() => void load().then(() => t.reload())} />
            </div>
          )}
        </div>
      </aside>
      {assign && issue && board && <AssignPicker card={issue} anchor={assign} board={board} mobile={mobile} onAssign={(to, note) => void t.actions.assign(issue, to, note).then(load)} onClose={() => setAssign(null)} />}
    </div>
  );
}

const PRIORITIES = [["none", "No priority"], ["low", "Low"], ["medium", "Normal"], ["high", "High"], ["urgent", "Urgent"]] as const;

/** Priority and labels: the task's own fields, saved through plan. Labels are discrete chips (a name may hold a comma); the
 * text being typed is its own state, so a refresh of the task never replaces it. */
function Fields({ issue, busy, plan }: { issue: IssueView; busy: boolean; plan: (p: TaskPlan) => Promise<boolean> }) {
  const [typed, setTyped] = useState("");
  const names = issue.labels.map((l) => l.name);
  const add = () => {
    const name = typed.trim();
    if (!name) return;
    if (!names.includes(name)) void plan({ labels: [...names, name] }).then((ok) => ok && setTyped(""));
    else setTyped("");
  };
  return (
    <div className="tp-fields">
      <label className="tk-sel">
        <select aria-label="Priority" value={issue.priority} disabled={busy} onChange={(e) => void plan({ priority: e.target.value as IssueView["priority"] })}>
          {PRIORITIES.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
        </select>
        <Icon name="chevron" size={12} />
      </label>
      {names.map((n) => (
        <span key={n} className="tp-chip">
          {n}
          <button type="button" aria-label={`Remove label ${n}`} disabled={busy} onClick={() => void plan({ labels: names.filter((x) => x !== n) })}><CloseIcon /></button>
        </span>
      ))}
      <input aria-label="Add a label" placeholder="Add a label" value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} onBlur={add} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())} />
    </div>
  );
}

/** Hands part of the task to someone: a sub-task under it, for you or an agent. */
function SubTask({ issue, board, busy, add }: { issue: IssueView; board: Board; busy: boolean; add: (title: string, to: string) => Promise<boolean> }) {
  const [title, setTitle] = useState("");
  const [to, setTo] = useState(board.assignees.find((a) => a.kind === "agent")?.key ?? "me");
  return (
    <form className="tp-sub" onSubmit={(e) => (e.preventDefault(), title.trim() && void add(title.trim(), to).then((ok) => ok && setTitle("")))}>
      <input aria-label={`Add a sub-task to ${issue.title}`} placeholder="Add a sub-task" value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
      <label className="tk-sel">
        <select aria-label="Who takes the sub-task" value={to} onChange={(e) => setTo(e.target.value)}>
          {board.assignees.map((a) => <option key={a.key} value={a.key}>{a.kind === "me" ? "You" : a.name}</option>)}
        </select>
        <Icon name="chevron" size={12} />
      </label>
      <Button size="sm" type="submit" disabled={busy || !title.trim()}>Add</Button>
    </form>
  );
}

/** An agent's task can repeat: set once here; its time, pause and Run now are the schedule's, on Tasks › Scheduled. */
function Repeats({ issue, zone, busy, save }: { issue: IssueView; zone: string; busy: boolean; save: (cron: string, tz: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const r = issue.recurring;
  if (r)
    return (
      <section className="tk-area">
        <h3>Repeats</h3>
        <p>{cronText(r.cron)} · {r.tz}{r.paused ? " · paused" : r.nextRunAt ? ` · next ${when(r.nextRunAt)}` : ""}</p>
        <a href="#/tasks/scheduled">Change it in Scheduled</a>
      </section>
    );
  if (!editing) return <Button disabled={busy || !assignable(issue)} onClick={() => setEditing(true)}>Make it repeat…</Button>;
  const submit = () => void save(text.trim(), zone).then((ok) => ok && setEditing(false));
  return (
    <section className="tk-area">
      <h3>Repeats</h3>
      <ScheduleField value={text} onChange={setText} zone={zone} />
      <div className="tk-acts">
        <Button variant="primary" disabled={busy || !text.trim()} onClick={submit}>Save</Button>
        <Button onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </section>
  );
}

function Files({ issue, busy, attach }: { issue: IssueView; busy: boolean; attach: (f: { name: string; mime: string; data: string }) => Promise<unknown> }) {
  const input = useRef<HTMLInputElement>(null);
  const [tooBig, setTooBig] = useState(false);
  const pick = (f: File | undefined) => {
    if (!f) return;
    setTooBig(f.size > MAX_FILE);
    if (f.size > MAX_FILE) return;
    const r = new FileReader();
    r.onload = () => void attach({ name: f.name, mime: f.type || "application/octet-stream", data: String(r.result).replace(/^data:[^,]*,/, "") });
    r.readAsDataURL(f);
  };
  return (
    <section className="tk-area files">
      <h3>Files</h3>
      {issue.files.length > 0 && (
        <ul>
          {issue.files.map((f) => (
            <li key={f.id}>
              <a href={tasksApi.fileHref(issue.id, f.id)} download={f.name}>{f.name}</a> <span className="muted small">{fileSize(f.size)}</span>
            </li>
          ))}
        </ul>
      )}
      <input ref={input} type="file" hidden onChange={(e) => (pick(e.target.files?.[0]), (e.target.value = ""))} />
      <div className="tk-acts"><Button size="sm" disabled={busy} onClick={() => input.current?.click()}>Attach a file…</Button></div>
      {tooBig && <p className="alert" role="alert">A file is at most 25 MB.</p>}
    </section>
  );
}
